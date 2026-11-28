import test from 'node:test';
import assert from 'node:assert/strict';

import { StreamingParser, TOOL_BEGIN, TOOL_END } from '../src/streaming-parser.js';
import { ContinuationPlanner, summarizeToolCalls } from '../src/continuation-planner.js';
import { AttemptStore } from '../src/attempt-store.js';

function buildParser(chunks, reason) {
  const parser = new StreamingParser();
  for (const chunk of chunks) {
    parser.write(chunk);
  }
  parser.end(reason);
  return parser;
}

test('未闭合工具调用不能执行：缺结束标记且 done 时拒绝', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser([`${TOOL_BEGIN}{"a":1}`], 'done');
  const decision = planner.plan({
    attemptId: 'a1',
    parserState: parser.getState(),
    parser,
  });
  assert.equal(decision.action, 'reject');
  assert.equal(decision.reasonCode, 'UNCLOSED_TOOL_CALL');
  assert.deepEqual(decision.executableToolCalls, []);
  assert.equal(decision.toolCallStatus.every((call) => call.executable === false), true);
});

test('max_tokens 下合法 JSON 前缀走 continue，前缀复用不重发', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser([`${TOOL_BEGIN}{"tool":"s","q":"ab`], 'max_tokens');
  const decision = planner.plan({
    attemptId: 'a2',
    parserState: parser.getState(),
    parser,
  });
  assert.equal(decision.action, 'continue');
  assert.equal(decision.reasonCode, 'TOOL_JSON_PREFIX_REUSABLE');
  assert.equal(decision.resumableContext.kind, 'tool_call');
  assert.ok(decision.resumableContext.enginePrefix.endsWith('"ab'));
  assert.equal(decision.regenerationRange, null);
  assert.equal(decision.clientResume.textToReplay, '');
});

test('值完整但缺结束标记：continue 且 reasonCode 反映只差标记', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser([`${TOOL_BEGIN}{"tool":"noop"}`], 'max_tokens');
  const decision = planner.plan({
    attemptId: 'a2b',
    parserState: parser.getState(),
    parser,
  });
  assert.equal(decision.action, 'continue');
  assert.equal(decision.reasonCode, 'TOOL_VALUE_COMPLETE_NEED_CLOSE_MARKER');
  assert.equal(decision.resumableContext.valueComplete, true);
});

test('非法 JSON 后缀走 regenerate，重生成范围从安全边界开始', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser([`${TOOL_BEGIN}{"tool":"x",}!!`], 'max_tokens');
  const state = parser.getState();
  const decision = planner.plan({
    attemptId: 'a3',
    parserState: state,
    parser,
  });
  assert.equal(decision.action, 'regenerate');
  assert.equal(decision.reasonCode, 'INVALID_JSON_SUFFIX');
  const range = decision.regenerationRange;
  assert.equal(range.kind, 'tool_call_suffix');
  assert.ok(range.discardFromContentIndex <= range.discardThroughContentIndex);
  assert.equal(
    decision.resumableContext.enginePrefix,
    parser.getRawPrefixUntilContentIndex(range.discardFromContentIndex),
  );
});

test('文本截断走 continue，仅重放客户端未 ACK 部分', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser(['hello world'], 'max_tokens');
  const decision = planner.plan({
    attemptId: 'a4',
    parserState: parser.getState(),
    parser,
    clientAckTextOffset: 6,
  });
  assert.equal(decision.action, 'continue');
  assert.equal(decision.clientResume.textOffset, 6);
  assert.equal(decision.clientResume.textToReplay, 'world');
  assert.equal(decision.duplicateRisk.level, 'medium');
});

test('客户端已 ACK 全部文本时无重放，重复风险为 low', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser(['hello'], 'max_tokens');
  const decision = planner.plan({
    attemptId: 'a5',
    parserState: parser.getState(),
    parser,
    clientAckTextOffset: 5,
  });
  assert.equal(decision.clientResume.textToReplay, '');
  assert.equal(decision.duplicateRisk.level, 'low');
});

test('重复请求复用原 attempt 决策，不产生新副作用', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser(['abc'], 'max_tokens');
  const first = planner.plan({
    attemptId: 'a6',
    idempotencyKey: 'key-6',
    parserState: parser.getState(),
    parser,
  });
  const second = planner.plan({
    attemptId: 'a6',
    idempotencyKey: 'key-6',
    parserState: parser.getState(),
    parser,
    clientAckTextOffset: 2,
  });
  assert.equal(second.reused, true);
  assert.equal(second.action, first.action);
  assert.equal(second.clientResume.textToReplay, 'c');
  assert.ok(second.duplicateRisk.factors.includes('attempt_reused_no_new_side_effects'));
  assert.equal(store.getExecutionCount('a6', 0), 0);
});

test('相同 attempt 不同 idempotencyKey 触发冲突拒绝', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser(['abc'], 'done');
  planner.plan({
    attemptId: 'a7',
    idempotencyKey: 'key-a',
    parserState: parser.getState(),
    parser,
  });
  const conflict = planner.plan({
    attemptId: 'a7',
    idempotencyKey: 'key-b',
    parserState: parser.getState(),
    parser,
  });
  assert.equal(conflict.action, 'reject');
  assert.equal(conflict.reasonCode, 'IDEMPOTENCY_KEY_CONFLICT');
});

test('取消竞争：流结束后到达的取消不推翻已定稿结果', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser(
    [`${TOOL_BEGIN}{"tool":"ok"}${TOOL_END}`],
    'done',
  );
  const first = planner.plan({
    attemptId: 'a8',
    parserState: parser.getState(),
    parser,
  });
  assert.equal(first.action, 'complete');
  const late = planner.plan({
    attemptId: 'a8',
    parserState: parser.getState(),
    parser,
    cancelled: true,
    cancelReason: 'user_changed_mind',
  });
  assert.equal(late.action, 'complete');
  assert.equal(late.lateCancelIgnored, true);
  assert.equal(late.duplicateRisk.level, 'high');
});

test('取消先于定稿：决策为 reject/CANCELLED', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser(['abc'], 'max_tokens');
  const decision = planner.plan({
    attemptId: 'a9',
    parserState: parser.getState(),
    parser,
    cancelled: true,
    cancelReason: 'user_cancel',
  });
  assert.equal(decision.action, 'reject');
  assert.equal(decision.reasonCode, 'CANCELLED');
  assert.equal(decision.cancelReason, 'user_cancel');
});

test('流未结束时请求续传被拒绝并提示高重复风险', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = new StreamingParser();
  parser.write('abc');
  const decision = planner.plan({
    attemptId: 'a10',
    parserState: parser.getState(),
    parser,
  });
  assert.equal(decision.action, 'reject');
  assert.equal(decision.reasonCode, 'STREAM_NOT_FINISHED');
  assert.equal(decision.duplicateRisk.level, 'high');
});

test('完整流返回 complete，完整工具帧可执行、未闭合帧不可执行', () => {
  const store = new AttemptStore();
  const planner = new ContinuationPlanner(store);
  const parser = buildParser(
    [`${TOOL_BEGIN}{"id":1}${TOOL_END}tail`],
    'done',
  );
  const decision = planner.plan({
    attemptId: 'a11',
    parserState: parser.getState(),
    parser,
  });
  assert.equal(decision.action, 'complete');
  assert.deepEqual(decision.executableToolCalls, [0]);
  const summary = summarizeToolCalls(parser.getState());
  assert.equal(summary[0].executable, true);
});

test('工具调用状态汇总覆盖 complete/partial/invalid', () => {
  const parser = new StreamingParser();
  parser.write(`${TOOL_BEGIN}{"id":1}${TOOL_END}`);
  parser.write(`${TOOL_BEGIN}{"id":2,"x":`);
  parser.end('max_tokens');
  const summary = summarizeToolCalls(parser.getState());
  assert.equal(summary[0].status, 'complete');
  assert.equal(summary[1].status, 'partial');
  assert.equal(summary[1].executable, false);
});
