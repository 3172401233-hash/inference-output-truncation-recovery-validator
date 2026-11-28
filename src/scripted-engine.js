import { TOOL_BEGIN, TOOL_END } from './streaming-parser.js';

/**
 * 脚本化假引擎：仅用于本地测试，不调用任何真实推理引擎、不访问网络。
 *
 * 每个脚本条目描述一次响应：
 *   { chunks: string[], finishReason: 'done' | 'max_tokens' }
 *
 * 调用方式：
 *   - generate({ prompt })：按顺序消费下一条脚本；
 *   - continueStream({ prefix })：优先匹配 continuationScripts[prefix]；
 *   - regenerate({ prefix })：优先匹配 regenerationScripts[prefix]。
 */
export class ScriptedEngine {
  constructor(scripts = []) {
    this.scripts = [...scripts];
    this.continuationScripts = new Map();
    this.regenerationScripts = new Map();
    this.calls = [];
  }

  onContinuation(prefix, script) {
    this.continuationScripts.set(prefix, script);
  }

  onRegeneration(prefix, script) {
    this.regenerationScripts.set(prefix, script);
  }

  generate(request) {
    const script = this.scripts.shift();
    if (!script) {
      throw new Error('ScriptedEngine: no more scripted responses');
    }
    this.calls.push({ kind: 'generate', request, script });
    return this.#materialize(script);
  }

  continueStream(request) {
    const script =
      this.continuationScripts.get(request.prefix) ||
      this.#fallback('continuation', request);
    this.calls.push({ kind: 'continue', request, script });
    return this.#materialize(script);
  }

  regenerate(request) {
    const script =
      this.regenerationScripts.get(request.prefix) ||
      this.#fallback('regeneration', request);
    this.calls.push({ kind: 'regenerate', request, script });
    return this.#materialize(script);
  }

  #fallback(kind, request) {
    if (request.kind === 'text') {
      return {
        chunks: [],
        finishReason: 'done',
        note: `fallback ${kind} for text prefix has nothing to add`,
      };
    }
    const suffix = kind === 'continuation' ? `${TOOL_END}` : `]${TOOL_END}`;
    return {
      chunks: [suffix],
      finishReason: 'done',
      note: `fallback ${kind} for prefix length ${request.prefix.length}`,
    };
  }

  #materialize(script) {
    const chunks = [...script.chunks];
    const finishReason = script.finishReason || 'done';
    return {
      chunks,
      finishReason,
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          yield chunk;
        }
        return { finishReason };
      },
    };
  }
}

export function toolFrame(json) {
  return `${TOOL_BEGIN}${json}${TOOL_END}`;
}
