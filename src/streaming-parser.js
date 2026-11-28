import { JsonScanner } from './json-scanner.js';

export const TOOL_BEGIN = '<<<TOOL_CALL[';
export const TOOL_END = ']>>>';

const MODE_TEXT = 'text';
const MODE_JSON = 'json';

/**
 * 流式输出解析器。
 *
 * 协议（仅用于本项目的本地测试协议，与任何真实推理引擎无关）：
 *   - 普通文本直接下发给客户端；
 *   - 工具调用以 <<<TOOL_CALL[ ... ]>>> 包裹，内部为 JSON 负载；
 *   - 帧标记本身不计入内容偏移，也不会下发给客户端。
 *
 * 偏移空间：
 *   - contentIndex：已接受的“内容字符”序号（文本 + 帧内 JSON），帧间连续；
 *   - textOffset：仅统计已下发文本字符，用作客户端 ACK 偏移；
 *   - rawIndex：底层原始 token 流位置，可通过 getRawPrefixUntilContentIndex 反查。
 */
export class StreamingParser {
  constructor() {
    this.mode = MODE_TEXT;
    this.markerBuffer = [];
    this.rawIndex = 0;
    this.contentIndex = 0;
    this.textOffset = 0;
    this.contentToRaw = [];
    this.textChunks = [];
    this.tokenLog = [];
    this.toolCalls = [];
    this.currentFrame = null;
    this.scanner = null;
    this.finished = false;
    this.truncation = null;
  }

  /**
   * 喂入一段原始 token（字符串）。返回本次新下发文本、当前帧状态与是否触达标记。
   */
  write(chunk, tokenId = null) {
    if (this.finished) {
      throw new Error('parser already finished');
    }
    const emittedText = [];
    const tokenEntry = {
      tokenId,
      raw: chunk,
      rawStart: this.rawIndex,
      rawEnd: this.rawIndex + chunk.length,
      textEmitted: '',
    };

    for (const char of chunk) {
      const rawPos = this.rawIndex;
      if (this.mode === MODE_TEXT) {
        this.#consumeTextChar(char, rawPos, emittedText);
      } else {
        this.#consumeJsonChar(char, rawPos);
      }
      this.rawIndex += 1;
    }

    tokenEntry.textEmitted = emittedText.join('');
    tokenEntry.rawEnd = this.rawIndex;
    this.tokenLog.push(tokenEntry);
    return {
      text: tokenEntry.textEmitted,
      mode: this.mode,
      inFrame: this.currentFrame !== null,
      frameId: this.currentFrame ? this.currentFrame.frameId : null,
    };
  }

  /**
   * 通知流结束。reason 为 'done' 或 'max_tokens'。
   * 返回完整快照：工具调用状态、截断位置、可续传上下文。
   */
  end(reason = 'done') {
    if (this.finished) {
      return this.getState();
    }
    this.finished = true;
    this.pendingReason = reason;

    if (this.markerBuffer.length > 0) {
      const pending = this.markerBuffer;
      this.markerBuffer = [];
      for (const item of pending) {
        if (this.mode === MODE_TEXT) {
          this.#appendText(item.char, item.rawPos);
        } else {
          this.#appendFrameChar(item.char, item.rawPos);
        }
      }
    }

    if (this.mode === MODE_JSON && this.currentFrame) {
      const frame = this.currentFrame;
      const result = this.scanner.end(frame.content.length - 1);
      if (reason === 'max_tokens') {
        frame.status = result.valid ? 'partial' : 'invalid';
      } else {
        frame.status = result.valid && result.complete ? 'complete' : 'invalid';
      }
      frame.valueComplete = Boolean(result.complete);
      frame.safeIndex = result.safeIndex;
      frame.errorIndex = result.errorIndex;
      this.truncation = {
        reason,
        kind: reason === 'max_tokens' ? 'tool_call' : 'dangling_tool_call',
        frameId: frame.frameId,
        frameStart: frame.frameStart,
        frameEnd: this.contentIndex,
        partialRaw: frame.content,
        jsonValid: result.valid,
        valueComplete: Boolean(result.complete),
        safeIndex: result.safeIndex,
        errorIndex: result.errorIndex,
      };
      this.toolCalls.push(frame);
    } else if (reason === 'max_tokens') {
      this.truncation = {
        reason,
        kind: 'text',
        frameId: null,
        textOffset: this.textOffset,
        contentIndex: this.contentIndex,
      };
    }

    this.currentFrame = null;
    this.scanner = null;

    return this.getState();
  }

  /**
   * 续传前重新打开解析器。end() 产生的截断快照保留，
   * 新 token 从当前 contentIndex 继续累积；再次 end() 会刷新截断信息。
   */
  reopen() {
    if (!this.finished) {
      return this;
    }
    this.finished = false;
    this.pendingReason = null;
    if (this.truncation && this.toolCalls.length > 0) {
      const last = this.toolCalls[this.toolCalls.length - 1];
      if (
        this.truncation.frameId === last.frameId &&
        (last.status === 'partial' || last.status === 'invalid' || last.status === 'dangling')
      ) {
        this.currentFrame = last;
        this.toolCalls.pop();
        this.scanner = this.#rebuildScanner(last.content);
        this.mode = MODE_JSON;
        this.truncation = null;
      }
    } else if (this.truncation && this.truncation.kind === 'text') {
      this.truncation = null;
    }
    return this;
  }

  #rebuildScanner(content) {
    const scanner = new JsonScanner();
    [...content].forEach((char, index) => scanner.accept(char, index));
    return scanner;
  }

  getState() {
    return {
      mode: this.mode,
      finished: this.finished,
      rawIndex: this.rawIndex,
      contentIndex: this.contentIndex,
      textOffset: this.textOffset,
      text: this.textChunks.join(''),
      contentToRaw: [...this.contentToRaw],
      tokenLog: this.tokenLog.map((entry) => ({ ...entry })),
      toolCalls: this.toolCalls.map((frame) => ({ ...frame })),
      openFrame: this.currentFrame ? { ...this.currentFrame } : null,
      truncation: this.truncation ? { ...this.truncation } : null,
    };
  }

  /** 返回内容偏移 contentIndex（不含）对应的原始流前缀，用于续传请求。 */
  getRawPrefixUntilContentIndex(index) {
    const bounded = Math.max(0, Math.min(index, this.contentToRaw.length));
    if (bounded === 0) {
      return '';
    }
    const rawEnd = this.contentToRaw[bounded - 1] + 1;
    return this.#rawBuffer().slice(0, rawEnd);
  }

  /** 返回文本偏移 afterOffset 之后的已下发文本，供重连客户端补齐。 */
  getTextAfter(afterOffset) {
    const full = this.textChunks.join('');
    return full.slice(Math.max(0, Math.min(afterOffset, full.length)));
  }

  /** 返回某帧开始前的原始流前缀 + 帧起始标记，用于重建续传请求。 */
  getRawPrefixForFrame(frame) {
    return this.getRawPrefixUntilContentIndex(frame.frameStart) + TOOL_BEGIN;
  }

  #consumeTextChar(char, rawPos, emittedText) {
    const marker = this.#matchMarker(char, rawPos, TOOL_BEGIN);
    if (marker === 'progress') {
      return;
    }
    if (marker === 'matched') {
      this.mode = MODE_JSON;
      this.#startFrame();
      return;
    }
    this.#appendText(char, rawPos, emittedText);
  }

  #consumeJsonChar(char, rawPos) {
    const marker = this.#matchMarker(char, rawPos, TOOL_END);
    if (marker === 'progress') {
      return;
    }
    if (marker === 'matched') {
      this.#closeFrame();
      return;
    }
    this.#appendFrameChar(char, rawPos);
  }

  #matchMarker(char, rawPos, marker) {
    const candidate = this.markerBuffer.map((item) => item.char).join('') + char;
    if (marker.startsWith(candidate)) {
      if (candidate === marker) {
        this.markerBuffer = [];
        return 'matched';
      }
      this.markerBuffer.push({ char, rawPos });
      return 'progress';
    }
    if (this.markerBuffer.length > 0) {
      const pending = this.markerBuffer;
      this.markerBuffer = [];
      for (const item of pending) {
        if (this.mode === MODE_TEXT) {
          this.#appendText(item.char, item.rawPos);
        } else {
          this.#appendFrameChar(item.char, item.rawPos);
        }
      }
      return this.#matchMarker(char, rawPos, marker);
    }
    return 'none';
  }

  #startFrame() {
    this.currentFrame = {
      frameId: this.toolCalls.length,
      frameStart: this.contentIndex,
      frameEnd: -1,
      content: '',
      status: 'open',
      valueComplete: false,
      safeIndex: -1,
      errorIndex: -1,
    };
    this.scanner = new JsonScanner();
  }

  #appendFrameChar(char, rawPos) {
    const frame = this.currentFrame;
    const localIndex = frame.content.length;
    frame.content += char;
    this.contentToRaw.push(rawPos);
    this.scanner.accept(char, localIndex);
    this.contentIndex += 1;
  }

  #closeFrame() {
    const frame = this.currentFrame;
    const result = this.scanner.end(frame.content.length - 1);
    frame.frameEnd = this.contentIndex;
    frame.status = result.valid && result.complete ? 'complete' : 'invalid';
    frame.valueComplete = Boolean(result.complete);
    frame.safeIndex = result.safeIndex;
    frame.errorIndex = result.errorIndex;
    this.toolCalls.push(frame);
    this.currentFrame = null;
    this.scanner = null;
    this.mode = MODE_TEXT;
  }

  #appendText(char, rawPos, emittedText = null) {
    this.textChunks.push(char);
    this.contentToRaw.push(rawPos);
    this.contentIndex += 1;
    this.textOffset += 1;
    if (emittedText) {
      emittedText.push(char);
    }
  }

  #rawBuffer() {
    return this.tokenLog.reduce((acc, entry) => acc + entry.raw, '');
  }
}
