import test from 'node:test';
import assert from 'node:assert/strict';

import { StreamingParser, TOOL_BEGIN, TOOL_END } from '../src/streaming-parser.js';

function feed(parser, chunks) {
  const emitted = [];
  for (const chunk of chunks) {
    emitted.push(parser.write(chunk).text);
  }
  return emitted.join('');
}

test('普通文本完整流式下发，无截断', () => {
  const parser = new StreamingParser();
  const text = feed(parser, ['hello ', 'world']);
  const state = parser.end('done');
  assert.equal(text, 'hello world');
  assert.equal(state.text, 'hello world');
  assert.equal(state.textOffset, 11);
  assert.equal(state.toolCalls.length, 0);
  assert.equal(state.truncation, null);
});

test('完整工具调用帧被解析且标记不进文本偏移', () => {
  const parser = new StreamingParser();
  const json = '{"tool":"echo","args":{"msg":"hi"}}';
  const text = feed(parser, ['pre', `${TOOL_BEGIN}${json}${TOOL_END}`, 'post']);
  const state = parser.end('done');
  assert.equal(text, 'prepost');
  assert.equal(state.toolCalls.length, 1);
  assert.equal(state.toolCalls[0].status, 'complete');
  assert.equal(state.toolCalls[0].content, json);
  assert.equal(state.textOffset, 7);
  assert.ok(state.contentIndex > state.textOffset);
});

test('JSON 截断：max_tokens 时帧标记为 partial 且不可执行', () => {
  const parser = new StreamingParser();
  feed(parser, [`${TOOL_BEGIN}{"tool":"search","query":"ab`]);
  const state = parser.end('max_tokens');
  assert.equal(state.truncation.kind, 'tool_call');
  assert.equal(state.truncation.jsonValid, true);
  assert.equal(state.truncation.valueComplete, false);
  assert.equal(state.toolCalls[0].status, 'partial');
  assert.equal(state.toolCalls[0].content, '{"tool":"search","query":"ab');
});

test('JSON 值已完整但缺少结束标记：valueComplete 为 true', () => {
  const parser = new StreamingParser();
  feed(parser, [`${TOOL_BEGIN}{"tool":"noop"}`]);
  const state = parser.end('max_tokens');
  assert.equal(state.truncation.kind, 'tool_call');
  assert.equal(state.truncation.valueComplete, true);
  assert.equal(state.toolCalls[0].status, 'partial');
});

test('非法 JSON 截断记录错误位置与安全边界', () => {
  const parser = new StreamingParser();
  feed(parser, [`${TOOL_BEGIN}{"tool":"x",}!!`]);
  const state = parser.end('max_tokens');
  assert.equal(state.truncation.jsonValid, false);
  assert.ok(state.truncation.errorIndex >= 0);
  assert.equal(state.toolCalls[0].status, 'invalid');
});

test('帧标记跨 token 分片仍能正确识别', () => {
  const parser = new StreamingParser();
  const emitted = feed(parser, ['a<<<TO', 'OL_C', 'ALL[{"k":1}]>>>', 'b']);
  const state = parser.end('done');
  assert.equal(emitted, 'ab');
  assert.equal(state.toolCalls[0].status, 'complete');
  assert.equal(state.toolCalls[0].content, '{"k":1}');
});

test('形似起始标记但未真正闭合时按普通文本处理', () => {
  const parser = new StreamingParser();
  feed(parser, ['x <<<TOOL_CA', 'Z y']);
  const state = parser.end('done');
  assert.equal(state.text, 'x <<<TOOL_CAZ y');
  assert.equal(state.toolCalls.length, 0);
});

test('多个工具帧，第二帧中断', () => {
  const parser = new StreamingParser();
  feed(parser, [
    `${TOOL_BEGIN}{"id":1}${TOOL_END}`,
    `${TOOL_BEGIN}{"id":2,"v":`,
  ]);
  const state = parser.end('max_tokens');
  assert.equal(state.toolCalls.length, 2);
  assert.equal(state.toolCalls[0].status, 'complete');
  assert.equal(state.toolCalls[1].status, 'partial');
  assert.equal(state.toolCalls[1].frameId, 1);
});

test('文本截断记录 text 类型截断与偏移', () => {
  const parser = new StreamingParser();
  feed(parser, ['partial text']);
  const state = parser.end('max_tokens');
  assert.equal(state.truncation.kind, 'text');
  assert.equal(state.truncation.textOffset, 12);
});

test('raw 前缀反查与文本窗口重放', () => {
  const parser = new StreamingParser();
  const json = '{"a":1}';
  feed(parser, ['abc', `${TOOL_BEGIN}${json}${TOOL_END}`, 'xyz']);
  const state = parser.end('done');
  const rawPrefix = parser.getRawPrefixUntilContentIndex(3 + json.length);
  assert.ok(rawPrefix.endsWith(json));
  assert.ok(!rawPrefix.includes(TOOL_END));
  assert.equal(parser.getTextAfter(4), 'yz');
  assert.equal(state.contentToRaw.length, state.contentIndex);
});

test('未闭合帧在 done 时归类为 dangling_tool_call', () => {
  const parser = new StreamingParser();
  feed(parser, [`${TOOL_BEGIN}{"a":1}`]);
  const state = parser.end('done');
  assert.equal(state.truncation.kind, 'dangling_tool_call');
  assert.equal(state.toolCalls[0].status, 'complete');
});
