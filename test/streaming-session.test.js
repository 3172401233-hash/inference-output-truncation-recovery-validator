import test from 'node:test';
import assert from 'node:assert/strict';

import { StreamingSession } from '../src/streaming-session.js';
import { ScriptedEngine, toolFrame } from '../src/scripted-engine.js';
import { TOOL_BEGIN, TOOL_END } from '../src/streaming-parser.js';

test('工具调用在 max_tokens 中断后续传闭合，且只执行一次', async () => {
  const prefix = `${TOOL_BEGIN}{"tool":"search","q":"ab`;
  const engine = new ScriptedEngine([
    { chunks: [prefix], finishReason: 'max_tokens' },
  ]);
  engine.onContinuation(prefix, {
    chunks: ['cde"}', TOOL_END],
    finishReason: 'done',
  });

  const session = new StreamingSession({ engine, maxTokens: prefix.length });
  const result = await session.run({ prompt: 'p', attemptId: 's1' });

  assert.equal(result.decision.action, 'complete');
  const state = session.parser.getState();
  assert.equal(state.toolCalls[0].status, 'complete');
  assert.deepEqual(result.executedToolCalls, [0]);
  assert.equal(session.store.getExecutionCount('s1', 0), 1);
  assert.ok(engine.calls.some((call) => call.kind === 'continue'));
  const joinedDeliveries = session.deliveries.map((d) => d.text).join('');
  assert.equal(joinedDeliveries, '');
});

test('重复 continuation 请求复用 attempt，工具不重复执行', async () => {
  const frame = toolFrame('{"tool":"echo"}');
  const engine = new ScriptedEngine([
    { chunks: [frame], finishReason: 'done' },
  ]);
  const session = new StreamingSession({ engine, maxTokens: 100 });
  const first = await session.run({
    prompt: 'p',
    attemptId: 's2',
    idempotencyKey: 'k2',
  });
  assert.equal(first.decision.action, 'complete');
  const retry = await session.requestContinuation({
    attemptId: 's2',
    idempotencyKey: 'k2',
  });
  assert.equal(retry.decision.reused, true);
  assert.equal(session.store.getExecutionCount('s2', 0), 1);
  assert.equal(engine.calls.filter((c) => c.kind === 'generate').length, 1);
});

test('非法 JSON 后缀触发回滚重生成，已交付文本不重复下发', async () => {
  const text = 'keep-this-text';
  const badFrame = `${TOOL_BEGIN}{"ok":true,}!!`;
  const engine = new ScriptedEngine([
    { chunks: [text, badFrame], finishReason: 'max_tokens' },
  ]);

  const session = new StreamingSession({ engine, maxTokens: 40 });
  const rollbackPrefix = `${text}${TOOL_BEGIN}{"ok":true`;
  engine.onRegeneration(rollbackPrefix, {
    chunks: [',"fixed":1}' + TOOL_END],
    finishReason: 'done',
  });

  const after = await session.run({ prompt: 'p', attemptId: 's3' });
  assert.equal(after.decision.action, 'complete');
  const range = after.decision.regenerationRange;
  assert.ok(engine.calls.some((call) => call.kind === 'regenerate'));
  const regenerateCall = engine.calls.find((call) => call.kind === 'regenerate');
  assert.equal(regenerateCall.request.prefix, rollbackPrefix);
  const frame = session.parser.getState().toolCalls[0];
  assert.equal(frame.status, 'complete');
  assert.deepEqual(JSON.parse(frame.content), { ok: true, fixed: 1 });

  const textDeliveries = session.deliveries
    .filter((d) => d.kind === 'delta')
    .map((d) => d.text)
    .join('');
  assert.equal(textDeliveries, text);
  assert.equal(session.deliveredTextOffset, text.length);
  assert.deepEqual(after.executedToolCalls, [0]);
  assert.ok(range);
});

test('客户端重连只重放未 ACK 文本，ACK 后不再重发', async () => {
  const engine = new ScriptedEngine([
    { chunks: ['hello world'], finishReason: 'max_tokens' },
  ]);
  const session = new StreamingSession({ engine, maxTokens: 11 });
  await session.run({ prompt: 'p', attemptId: 's4' });

  const firstReconnect = session.reconnect(5);
  assert.equal(firstReconnect.replayText, ' world');

  session.ack(11);
  const secondReconnect = session.reconnect(11);
  assert.equal(secondReconnect.replayText, '');
});

test('文本截断续传：新文本实时下发且不重放历史', async () => {
  const engine = new ScriptedEngine([
    { chunks: ['abc'], finishReason: 'max_tokens' },
  ]);
  engine.onContinuation('abc', {
    chunks: ['def'],
    finishReason: 'done',
  });
  const session = new StreamingSession({ engine, maxTokens: 3 });
  await session.run({ prompt: 'p', attemptId: 's5' });
  const result = await session.requestContinuation({ attemptId: 's5' });
  assert.equal(result.decision.action, 'complete');
  assert.equal(session.parser.getState().text, 'abcdef');
  const deltas = session.deliveries
    .filter((d) => d.kind === 'delta')
    .map((d) => d.text);
  assert.deepEqual(deltas, ['abc', 'def']);
});

test('取消竞争：续传泵收到取消后未闭合帧绝不执行', async () => {
  const prefix = `${TOOL_BEGIN}{"tool":"x"`;
  const engine = new ScriptedEngine([
    { chunks: [prefix], finishReason: 'max_tokens' },
  ]);
  engine.onContinuation(prefix, {
    chunks: [':1', TOOL_END],
    finishReason: 'done',
  });
  const session = new StreamingSession({ engine, maxTokens: prefix.length });

  const response = engine.generate({ prompt: 'p', maxTokens: prefix.length });
  const finishReason = await session.consumeForTest(response, prefix.length);
  session.parser.end(finishReason);
  session.store.put({
    attemptId: 's6',
    idempotencyKey: null,
    cancelled: false,
    decision: null,
    createdAt: Date.now(),
  });
  session.attemptId = 's6';

  session.cancel('user_cancel');
  const result = await session.requestContinuation({ attemptId: 's6' });

  const state = session.parser.getState();
  assert.notEqual(state.toolCalls[0].status, 'complete');
  assert.deepEqual(result.executedToolCalls, []);
  assert.equal(result.decision.action, 'reject');
  assert.match(result.decision.reasonCode, /CANCELLED/);
  assert.equal(engine.calls.filter((call) => call.kind === 'continue').length, 0);
});

test('maxTokens 限制在 token 边界精确截断', async () => {
  const engine = new ScriptedEngine([
    { chunks: ['0123456789'], finishReason: 'done' },
  ]);
  const session = new StreamingSession({ engine, maxTokens: 4 });
  const result = await session.run({ prompt: 'p', attemptId: 's7' });
  assert.equal(session.initialTokensConsumed, 4);
  assert.equal(session.parser.getState().text, '0123');
  assert.equal(session.initialTruncation.reason, 'max_tokens');
});

test('未注入引擎时构造失败', () => {
  assert.throws(() => new StreamingSession({ maxTokens: 10 }), /injected engine/);
});
