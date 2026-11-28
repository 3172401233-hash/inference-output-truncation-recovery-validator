import test from 'node:test';
import assert from 'node:assert/strict';

import { JsonScanner } from '../src/json-scanner.js';

function scan(text) {
  const scanner = new JsonScanner();
  [...text].forEach((char, index) => scanner.accept(char, index));
  return scanner.end(text.length - 1);
}

test('完整对象在闭合大括号处完成', () => {
  const result = scan('{"a":1}');
  assert.equal(result.valid, true);
  assert.equal(result.complete, true);
  assert.equal(result.safeIndex, 6);
});

test('截断在字符串内部：保持合法但未完成，安全边界停在字符串开始前', () => {
  const text = '{"name":"abc';
  const result = scan(text);
  assert.equal(result.valid, true);
  assert.equal(result.complete, false);
  assert.ok(result.safeIndex < text.length - 1);
  assert.equal(text.slice(0, result.safeIndex + 1), '{"name"');
});

test('转义引号不会提前结束字符串', () => {
  const scanner = new JsonScanner();
  [...'{"a":"x\\"}'].forEach((char, index) => scanner.accept(char, index));
  const result = scanner.end(7);
  assert.equal(result.valid, true);
  assert.equal(result.complete, false);
  assert.equal(scanner.inString, true);
});

test('括号不匹配立刻标记非法并记录错误位置', () => {
  const result = scan('{"a":1]');
  assert.equal(result.valid, false);
  assert.equal(result.errorIndex, 6);
});

test('已闭合值之后出现多余字符属于非法', () => {
  const result = scan('{"a":1}x');
  assert.equal(result.valid, false);
  assert.equal(result.errorIndex, 7);
});

test('数字与字面量截断判定', () => {
  assert.equal(scan('123').complete, true);
  assert.equal(scan('12.').complete, false);
  assert.equal(scan('tru').complete, false);
  assert.equal(scan('true').complete, true);
  assert.equal(scan('nulx').valid, false);
});

test('数组嵌套深度与安全边界', () => {
  const result = scan('[[1,2],');
  assert.equal(result.valid, true);
  assert.equal(result.complete, false);
  assert.equal(result.safeIndex, 5);
});
