/**
 * 续传规划器：根据解析快照、客户端 ACK、取消信号与 continuation 请求，
 * 在 continue / regenerate / reject / complete 之间做确定性决策。
 *
 * 不变量：
 *   1. 已交付（客户端已 ACK）的文本不会被要求重发；
 *   2. 未闭合的工具调用绝不标记为可执行；
 *   3. 相同 attemptId + idempotencyKey 的重复请求复用原决策，不产生新副作用；
 *   4. 取消与流结束竞争时，已完成的结果保留，未完成的尝试转入 rejected/cancelled。
 */
export class ContinuationPlanner {
  constructor(attemptStore) {
    this.store = attemptStore;
  }

  plan(input) {
    const {
      attemptId,
      idempotencyKey = null,
      parserState,
      parser = null,
      clientAckTextOffset = 0,
      cancelled = false,
      cancelReason = null,
      requestType = 'continuation',
    } = input;

    const existing = this.store.get(attemptId);
    if (existing) {
      const reused = this.#reuseExisting(
        existing,
        idempotencyKey,
        cancelled,
        clientAckTextOffset,
        parserState,
      );
      if (reused) {
        return reused;
      }
    }

    const toolCallStatus = summarizeToolCalls(parserState);
    const truncation = parserState.truncation;

    if (cancelled) {
      const decision = this.#baseDecision({
        action: 'reject',
        attemptId,
        idempotencyKey,
        parserState,
        toolCallStatus,
        clientAckTextOffset,
        reasonCode:
          parserState.truncation &&
          (parserState.truncation.kind === 'tool_call' ||
            parserState.truncation.kind === 'dangling_tool_call')
            ? 'CANCELLED_UNCLOSED_TOOL_CALL'
            : 'CANCELLED',
        duplicateRisk: {
          level: 'high',
          factors:
            parserState.truncation &&
            (parserState.truncation.kind === 'tool_call' ||
              parserState.truncation.kind === 'dangling_tool_call')
              ? ['attempt_cancelled', 'unclosed_tool_call_not_executed']
              : ['attempt_cancelled'],
        },
      });
      decision.cancelReason = cancelReason;
      return this.#persist(attemptId, idempotencyKey, decision);
    }

    if (requestType === 'reject') {
      const decision = this.#baseDecision({
        action: 'reject',
        attemptId,
        idempotencyKey,
        parserState,
        toolCallStatus,
        clientAckTextOffset,
        reasonCode: 'CLIENT_REJECTED',
        duplicateRisk: { level: 'low', factors: ['explicit_reject'] },
      });
      return this.#persist(attemptId, idempotencyKey, decision);
    }

    if (!parserState.finished) {
      const decision = this.#baseDecision({
        action: 'reject',
        attemptId,
        idempotencyKey,
        parserState,
        toolCallStatus,
        clientAckTextOffset,
        reasonCode: 'STREAM_NOT_FINISHED',
        duplicateRisk: { level: 'high', factors: ['state_still_moving'] },
      });
      return this.#persist(attemptId, idempotencyKey, decision);
    }

    if (truncation && truncation.kind === 'dangling_tool_call') {
      const decision = this.#baseDecision({
        action: 'reject',
        attemptId,
        idempotencyKey,
        parserState,
        toolCallStatus,
        clientAckTextOffset,
        reasonCode: 'UNCLOSED_TOOL_CALL',
        duplicateRisk: {
          level: 'high',
          factors: ['unclosed_tool_call_must_not_execute'],
        },
      });
      decision.toolCallStatus = toolCallStatus;
      return this.#persist(attemptId, idempotencyKey, decision);
    }

    if (!truncation || truncation.reason === 'done') {
      const decision = this.#baseDecision({
        action: 'complete',
        attemptId,
        idempotencyKey,
        parserState,
        toolCallStatus,
        clientAckTextOffset,
        reasonCode: 'STREAM_DONE',
        duplicateRisk: this.#riskForComplete(parserState, clientAckTextOffset),
      });
      decision.executableToolCalls = toolCallStatus
        .filter((call) => call.status === 'complete')
        .map((call) => call.frameId);
      return this.#persist(attemptId, idempotencyKey, decision);
    }

    if (truncation.kind === 'tool_call') {
      const decision = this.#planToolCallTruncation(
        attemptId,
        idempotencyKey,
        parserState,
        parser,
        truncation,
        toolCallStatus,
        clientAckTextOffset,
      );
      return this.#persist(attemptId, idempotencyKey, decision);
    }

    const decision = this.#planTextTruncation(
      attemptId,
      idempotencyKey,
      parserState,
      truncation,
      toolCallStatus,
      clientAckTextOffset,
    );
    return this.#persist(attemptId, idempotencyKey, decision);
  }

  #planToolCallTruncation(
    attemptId,
    idempotencyKey,
    parserState,
    parser,
    truncation,
    toolCallStatus,
    clientAckTextOffset,
  ) {
    const frameStart = truncation.frameStart;
    const base = {
      attemptId,
      idempotencyKey,
      parserState,
      toolCallStatus,
      clientAckTextOffset,
    };

    if (truncation.jsonValid) {
      const decision = this.#baseDecision({
        ...base,
        action: 'continue',
        reasonCode: truncation.valueComplete
          ? 'TOOL_VALUE_COMPLETE_NEED_CLOSE_MARKER'
          : 'TOOL_JSON_PREFIX_REUSABLE',
        duplicateRisk: {
          level: 'low',
          factors: [
            'prefix_reused_no_resend',
            truncation.valueComplete ? 'only_marker_missing' : 'partial_json_continued',
          ],
        },
      });
      decision.resumableContext = {
        kind: 'tool_call',
        frameId: truncation.frameId,
        enginePrefix: parser
          ? parser.getRawPrefixUntilContentIndex(truncation.frameEnd)
          : this.#fallbackToolPrefix(parserState, truncation),
        frameStart,
        frameEnd: truncation.frameEnd,
        prefixContentIndex: truncation.frameEnd,
        partialJson: truncation.partialRaw,
        valueComplete: truncation.valueComplete,
      };
      decision.regenerationRange = null;
      decision.clientResume = {
        textOffset: parserState.textOffset,
        textToReplay: '',
        note: '工具调用帧不下发客户端；无需重发文本',
      };
      return decision;
    }

    const safeLocalIndex = truncation.safeIndex;
    const safeGlobalIndex = safeLocalIndex < 0 ? frameStart : frameStart + safeLocalIndex + 1;
    const decision = this.#baseDecision({
      ...base,
      action: 'regenerate',
      reasonCode: 'INVALID_JSON_SUFFIX',
      duplicateRisk: {
        level: 'medium',
        factors: ['invalid_suffix_discarded', 'regeneration_starts_at_safe_boundary'],
      },
    });
    decision.regenerationRange = {
      kind: 'tool_call_suffix',
      frameId: truncation.frameId,
      discardFromContentIndex: safeGlobalIndex,
      discardThroughContentIndex: truncation.frameEnd,
      frameStart,
      safeLocalIndex,
    };
    decision.resumableContext = {
      kind: 'tool_call',
      frameId: truncation.frameId,
      enginePrefix: parser
        ? parser.getRawPrefixUntilContentIndex(safeGlobalIndex)
        : this.#fallbackToolPrefix(parserState, {
            frameStart,
            frameEnd: safeGlobalIndex,
            partialRaw: truncation.partialRaw.slice(0, safeLocalIndex + 1),
          }),
      frameStart,
      prefixContentIndex: safeGlobalIndex,
      partialJson: truncation.partialRaw.slice(0, safeLocalIndex + 1),
      valueComplete: false,
    };
    decision.clientResume = {
      textOffset: parserState.textOffset,
      textToReplay: '',
      note: '重生成只影响未下发的工具帧',
    };
    return decision;
  }

  #planTextTruncation(
    attemptId,
    idempotencyKey,
    parserState,
    truncation,
    toolCallStatus,
    clientAckTextOffset,
  ) {
    const decision = this.#baseDecision({
      action: 'continue',
      attemptId,
      idempotencyKey,
      parserState,
      toolCallStatus,
      clientAckTextOffset,
      reasonCode: 'TEXT_TRUNCATED',
      duplicateRisk: {
        level: clientAckTextOffset >= parserState.textOffset ? 'low' : 'medium',
        factors:
          clientAckTextOffset >= parserState.textOffset
            ? ['all_delivered_text_acked']
            : ['unacked_text_will_be_replayed_once'],
      },
    });
    decision.resumableContext = {
      kind: 'text',
      enginePrefix: parserState.text,
      contentIndex: parserState.contentIndex,
      textOffset: parserState.textOffset,
    };
    decision.regenerationRange = null;
    decision.clientResume = {
      textOffset: Math.min(clientAckTextOffset, parserState.textOffset),
      textToReplay: parserState.text.slice(
        Math.min(clientAckTextOffset, parserState.textOffset),
      ),
      note: '仅重放客户端尚未 ACK 的文本，已确认部分不重发',
    };
    return decision;
  }

  #reuseExisting(existing, idempotencyKey, cancelled, clientAckTextOffset, parserState) {
    if (!existing.decision) {
      return null;
    }
    const keyMismatch =
      idempotencyKey !== null &&
      existing.idempotencyKey !== null &&
      idempotencyKey !== existing.idempotencyKey;

    const decision = this.#cloneDecision(existing.decision);
    decision.reused = true;
    decision.originalAttemptId = existing.attemptId;

    if (keyMismatch) {
      decision.action = 'reject';
      decision.reasonCode = 'IDEMPOTENCY_KEY_CONFLICT';
      decision.duplicateRisk = {
        level: 'high',
        factors: ['idempotency_key_conflict', 'original_result_preserved'],
      };
      return decision;
    }

    if (cancelled && !existing.cancelled) {
      decision.duplicateRisk = {
        ...decision.duplicateRisk,
        level: 'high',
        factors: [...decision.duplicateRisk.factors, 'late_cancel_ignored_result_already_finalized'],
      };
      decision.lateCancelIgnored = true;
    }

    if (decision.clientResume) {
      const ack = Math.min(clientAckTextOffset, parserState.textOffset);
      decision.clientResume = {
        textOffset: ack,
        textToReplay: parserState.text.slice(ack),
        note: '重连：按最新 ACK 收敛重放范围',
      };
    }
    decision.duplicateRisk.factors.push('attempt_reused_no_new_side_effects');
    return decision;
  }

  #baseDecision({
    action,
    attemptId,
    idempotencyKey,
    parserState,
    toolCallStatus,
    clientAckTextOffset,
    reasonCode,
    duplicateRisk,
  }) {
    return {
      attemptId,
      idempotencyKey,
      action,
      reasonCode,
      reused: false,
      executableToolCalls: [],
      toolCallStatus,
      resumableContext: null,
      regenerationRange: null,
      clientResume: {
        textOffset: Math.min(clientAckTextOffset, parserState.textOffset),
        textToReplay: parserState.text.slice(
          Math.min(clientAckTextOffset, parserState.textOffset),
        ),
        note: '默认重放窗口；特定动作会覆盖',
      },
      duplicateRisk,
      stateFingerprint: fingerprint(parserState),
    };
  }

  #fallbackToolPrefix(parserState, truncation) {
    return parserState.text + truncation.partialRaw;
  }

  #riskForComplete(parserState, clientAckTextOffset) {
    if (clientAckTextOffset >= parserState.textOffset) {
      return { level: 'low', factors: ['stream_done_all_text_acked'] };
    }
    return {
      level: 'medium',
      factors: ['stream_done_unacked_text_replayed_once'],
    };
  }

  #persist(attemptId, idempotencyKey, decision) {
    const existing = this.store.get(attemptId);
    if (existing) {
      existing.decision = this.#cloneDecision(decision);
      existing.idempotencyKey = idempotencyKey;
      existing.cancelled =
        decision.action === 'reject' &&
        (decision.reasonCode === 'CANCELLED' ||
          decision.reasonCode === 'CANCELLED_UNCLOSED_TOOL_CALL');
    } else {
      this.store.put({
        attemptId,
        idempotencyKey,
        cancelled:
          decision.action === 'reject' &&
          (decision.reasonCode === 'CANCELLED' ||
            decision.reasonCode === 'CANCELLED_UNCLOSED_TOOL_CALL'),
        decision: this.#cloneDecision(decision),
        createdAt: Date.now(),
      });
    }
    return this.#cloneDecision(decision);
  }

  #cloneDecision(decision) {
    return structuredClone(decision);
  }
}

export function summarizeToolCalls(parserState) {
  const completed = parserState.toolCalls.map((frame) => ({
    frameId: frame.frameId,
    status: frame.status,
    executable: frame.status === 'complete',
    frameStart: frame.frameStart,
    frameEnd: frame.frameEnd,
    valueComplete: frame.valueComplete,
  }));
  if (parserState.openFrame) {
    completed.push({
      frameId: parserState.openFrame.frameId,
      status: 'open',
      executable: false,
      frameStart: parserState.openFrame.frameStart,
      frameEnd: -1,
      valueComplete: false,
    });
  }
  if (
    parserState.truncation &&
    (parserState.truncation.kind === 'tool_call' ||
      parserState.truncation.kind === 'dangling_tool_call')
  ) {
    const truncation = parserState.truncation;
    const index = completed.findIndex((call) => call.frameId === truncation.frameId);
    const summary = {
      frameId: truncation.frameId,
      status: truncation.kind === 'tool_call'
        ? (truncation.jsonValid ? 'partial' : 'invalid')
        : 'dangling',
      executable: false,
      frameStart: truncation.frameStart,
      frameEnd: truncation.frameEnd,
      valueComplete: truncation.valueComplete,
      safeIndex: truncation.safeIndex,
      errorIndex: truncation.errorIndex,
    };
    if (index >= 0) {
      completed[index] = summary;
    } else {
      completed.push(summary);
    }
  }
  return completed;
}

export function fingerprint(parserState) {
  const truncation = parserState.truncation;
  return [
    `raw:${parserState.rawIndex}`,
    `content:${parserState.contentIndex}`,
    `text:${parserState.textOffset}`,
    `frames:${parserState.toolCalls.length}`,
    truncation ? `trunc:${truncation.kind}:${truncation.reason}` : 'trunc:none',
  ].join('|');
}
