import { StreamingParser } from './streaming-parser.js';
import { ContinuationPlanner, summarizeToolCalls } from './continuation-planner.js';
import { AttemptStore } from './attempt-store.js';

/**
 * 流式会话编排：
 *   run()        首次生成，按 maxTokens 截断；
 *   requestContinuation() 续传/重生成/拒绝决策；
 *   reconnect()  客户端重连，只重放未 ACK 文本；
 *   cancel()     取消；与流结束竞争时由规划器确定性裁决。
 *
 * 引擎通过依赖注入提供（默认测试用 ScriptedEngine），本模块不包含
 * 任何真实推理引擎调用。
 */
export class StreamingSession {
  constructor({ engine, maxTokens, attemptStore = new AttemptStore() } = {}) {
    if (!engine) {
      throw new Error('StreamingSession requires an injected engine');
    }
    this.engine = engine;
    this.maxTokens = maxTokens;
    this.store = attemptStore;
    this.planner = new ContinuationPlanner(attemptStore);
    this.parser = new StreamingParser();
    this.attemptId = null;
    this.idempotencyKey = null;
    this.deliveredTextOffset = 0;
    this.clientAckTextOffset = 0;
    this.deliveries = [];
    this.cancelled = false;
    this.cancelReason = null;
    this.finishReason = null;
    this.tokensConsumed = 0;
    this.initialTokensConsumed = 0;
    this.executedToolCalls = new Set();
    this.lastDecision = null;
    this.initialTruncation = null;
  }

  async run({ prompt, attemptId, idempotencyKey = null, tokenLimit = this.maxTokens }) {
    if (this.store.has(attemptId)) {
      return this.requestContinuation({
        attemptId,
        idempotencyKey,
        clientAckTextOffset: this.clientAckTextOffset,
      });
    }
    this.attemptId = attemptId;
    this.idempotencyKey = idempotencyKey;
    const response = this.engine.generate({ prompt, maxTokens: tokenLimit });
    const finishReason = await this.#pump(response, tokenLimit);
    this.finishReason = finishReason;
    const state = this.parser.end(finishReason);
    this.initialTruncation = state.truncation ? { ...state.truncation } : null;
    this.store.put({
      attemptId,
      idempotencyKey,
      cancelled: false,
      decision: null,
      createdAt: Date.now(),
    });
    this.#executeClosedToolCalls(state);
    return this.requestContinuation({
      attemptId,
      idempotencyKey,
      clientAckTextOffset: this.clientAckTextOffset,
    });
  }

  async requestContinuation({
    attemptId = this.attemptId,
    idempotencyKey = this.idempotencyKey,
    clientAckTextOffset = this.clientAckTextOffset,
    cancelled = this.cancelled,
    cancelReason = this.cancelReason,
    requestType = 'continuation',
  } = {}) {
    let decision = this.#makeDecision({
      attemptId,
      idempotencyKey,
      clientAckTextOffset,
      cancelled,
      cancelReason,
      requestType,
    });

    if (decision.action === 'continue' || decision.action === 'regenerate') {
      const finishReason =
        decision.action === 'continue'
          ? await this.#applyContinue(decision)
          : await this.#applyRegenerate(decision);
      if (finishReason === 'cancelled') {
        decision = this.planner.plan({
          attemptId,
          idempotencyKey,
          parserState: this.parser.getState(),
          parser: this.parser,
          clientAckTextOffset,
          cancelled: true,
          cancelReason: this.cancelReason,
        });
      } else {
        const state = this.parser.getState();
        const terminal = this.#terminalDecision(state, decision);
        decision = {
          ...decision,
          ...terminal,
          stateFingerprint: this.#fingerprint(state),
          toolCallStatus: summarizeToolCalls(state),
          executableToolCalls: state.toolCalls
            .filter((frame) => frame.status === 'complete')
            .map((frame) => frame.frameId),
        };
        this.#overwriteStoredDecision(attemptId, idempotencyKey, decision);
      }
    }

    this.lastDecision = decision;
    return {
      decision,
      state: this.parser.getState(),
      deliveredTextOffset: this.deliveredTextOffset,
      clientAckTextOffset: this.clientAckTextOffset,
      executedToolCalls: [...this.executedToolCalls],
    };
  }

  #makeDecision({
    attemptId,
    idempotencyKey,
    clientAckTextOffset,
    cancelled,
    cancelReason,
    requestType = 'continuation',
  }) {
    return this.planner.plan({
      attemptId,
      idempotencyKey,
      parserState: this.parser.getState(),
      parser: this.parser,
      clientAckTextOffset,
      cancelled,
      cancelReason,
      requestType,
    });
  }

  #terminalAction(state) {
    const badFrame = state.toolCalls.find((frame) => frame.status !== 'complete');
    if (!badFrame) {
      return { action: 'complete', reasonCode: 'STREAM_DONE' };
    }
    if (badFrame.status === 'invalid') {
      return { action: 'reject', reasonCode: 'INVALID_TOOL_CALL_UNRECOVERED' };
    }
    return { action: 'reject', reasonCode: 'UNCLOSED_TOOL_CALL' };
  }

  #terminalDecision(state, previousDecision) {
    if (state.truncation) {
      return {
        action: previousDecision.action,
        reasonCode: previousDecision.reasonCode,
      };
    }
    return this.#terminalAction(state);
  }

  #fingerprint(state) {
    return [
      `raw:${state.rawIndex}`,
      `content:${state.contentIndex}`,
      `text:${state.textOffset}`,
      `frames:${state.toolCalls.length}`,
      state.truncation ? `trunc:${state.truncation.kind}` : 'trunc:none',
    ].join('|');
  }

  #overwriteStoredDecision(attemptId, idempotencyKey, decision) {
    const existing = this.store.get(attemptId);
    if (existing) {
      existing.decision = decision;
      existing.cancelled = false;
      existing.idempotencyKey = idempotencyKey;
      return;
    }
    this.store.put({
      attemptId,
      idempotencyKey,
      cancelled: false,
      decision,
      createdAt: Date.now(),
    });
  }

  reconnect(clientAckTextOffset) {
    this.clientAckTextOffset = Math.max(
      0,
      Math.min(clientAckTextOffset, this.parser.textOffset),
    );
    const replay = this.parser.getTextAfter(this.clientAckTextOffset);
    return {
      clientAckTextOffset: this.clientAckTextOffset,
      replayText: replay,
      toolCallStatus: summarizeToolCalls(this.parser.getState()),
      finishReason: this.finishReason,
    };
  }

  ack(textOffset) {
    this.clientAckTextOffset = Math.max(
      this.clientAckTextOffset,
      Math.min(textOffset, this.parser.textOffset),
    );
    return this.clientAckTextOffset;
  }

  cancel(reason = 'client_cancelled') {
    this.cancelled = true;
    this.cancelReason = reason;
    return { cancelled: true, reason };
  }

  /** 测试辅助：直接消费一个引擎响应，不触发规划器。 */
  async consumeForTest(response, tokenLimit) {
    return this.#pump(response, tokenLimit);
  }

  async #pump(response, tokenLimit) {
    let finishReason = 'done';
    for await (const chunk of response) {
      if (this.cancelled) {
        return 'cancelled';
      }
      const remaining = tokenLimit - this.tokensConsumed;
      if (remaining <= 0) {
        return 'max_tokens';
      }
      const piece = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
      const result = this.parser.write(piece, `t${this.tokensConsumed}`);
      this.tokensConsumed += piece.length;
      this.initialTokensConsumed += piece.length;
      if (result.text) {
        this.#deliver(result.text);
      }
      if (piece.length < chunk.length || this.tokensConsumed >= tokenLimit) {
        finishReason = 'max_tokens';
        return finishReason;
      }
    }
    return finishReason;
  }

  async #applyContinue(decision) {
    const { resumableContext } = decision;
    this.parser.reopen();
    const response = this.engine.continueStream({
      prefix: resumableContext.enginePrefix,
      kind: resumableContext.kind,
    });
    const finishReason = await this.#pumpContinuation(response);
    if (finishReason === 'cancelled') {
      this.parser.end('cancelled');
      return finishReason;
    }
    const state = this.parser.end(finishReason);
    this.finishReason = finishReason;
    this.#executeClosedToolCalls(state);
    return finishReason;
  }

  async #applyRegenerate(decision) {
    const { regenerationRange, resumableContext } = decision;
    this.#rollbackTo(regenerationRange.discardFromContentIndex);
    const response = this.engine.regenerate({
      prefix: resumableContext.enginePrefix,
      range: regenerationRange,
    });
    const finishReason = await this.#pumpContinuation(response);
    if (finishReason === 'cancelled') {
      this.parser.end('cancelled');
      return finishReason;
    }
    const state = this.parser.end(finishReason);
    this.finishReason = finishReason;
    this.#executeClosedToolCalls(state);
    return finishReason;
  }

  async #pumpContinuation(response) {
    let finishReason = response.finishReason || 'done';
    for await (const chunk of response) {
      if (this.cancelled) {
        return 'cancelled';
      }
      const result = this.parser.write(chunk, `c${this.tokensConsumed}`);
      this.tokensConsumed += chunk.length;
      if (result.text) {
        this.#deliver(result.text);
      }
    }
    return finishReason;
  }

  #rollbackTo(contentIndex) {
    const snapshot = this.parser.getState();
    const rawPrefix = this.#rawPrefix(snapshot, contentIndex);
    const parser = new StreamingParser();
    let rebuiltText = '';
    for (const char of rawPrefix) {
      const result = parser.write(char);
      rebuiltText += result.text;
    }
    parser.finished = false;
    parser.truncation = null;
    const alreadyAcked = Math.min(this.clientAckTextOffset, rebuiltText.length);
    const unackedRebuiltText = rebuiltText.slice(alreadyAcked);
    this.deliveredTextOffset = parser.textOffset;
    this.clientAckTextOffset = alreadyAcked;
    this.parser = parser;
    this.planner = new ContinuationPlanner(this.store);
    if (unackedRebuiltText) {
      this.deliveries.push({ kind: 'rollback_rebuild', text: unackedRebuiltText });
    }
  }

  #rawPrefix(snapshot, contentIndex) {
    const raw = snapshot.tokenLog.reduce((acc, entry) => acc + entry.raw, '');
    const bounded = Math.min(contentIndex, snapshot.contentToRaw.length);
    if (bounded === 0) {
      return '';
    }
    const rawEnd = snapshot.contentToRaw[bounded - 1] + 1;
    return raw.slice(0, rawEnd);
  }

  #deliver(text) {
    this.deliveries.push({
      kind: 'delta',
      text,
      fromOffset: this.deliveredTextOffset,
      toOffset: this.deliveredTextOffset + text.length,
    });
    this.deliveredTextOffset += text.length;
  }

  #executeClosedToolCalls(state) {
    for (const frame of state.toolCalls) {
      if (frame.status === 'complete' && !this.executedToolCalls.has(frame.frameId)) {
        const count = this.store.recordExecution(this.attemptId, frame.frameId);
        if (count !== 1) {
          throw new Error(`tool call ${frame.frameId} executed ${count} times`);
        }
        this.executedToolCalls.add(frame.frameId);
      }
      if (frame.status !== 'complete' && this.executedToolCalls.has(frame.frameId)) {
        throw new Error(`non-complete frame ${frame.frameId} must never execute`);
      }
    }
  }
}
