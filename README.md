# inference-output-truncation-recovery-validator

流式输出截断恢复与续传规划参考实现。处理模型在工具调用 JSON 尚未闭合时
达到 `max_tokens`、客户端重连重试、取消与流结束竞争等场景，保证：

- 已交付并被客户端确认（ACK）的文本不会被重复下发；
- 未闭合的工具调用绝不会被标记为可执行；
- 相同 `attemptId` + `idempotencyKey` 的重复请求复用原 attempt 结果，不产生重复副作用；
- 截断位置可恢复，并在“续传 / 重新生成 / 拒绝”之间给出确定性决策。

## 运行环境

- Node.js `24.16.0`（仅使用内置 `node:test`、`node:assert`，无第三方依赖）

```bash
node --test
# 或
npm test
```

## 不调用真实推理引擎

本项目是纯本地的协议与状态机实现，不包含任何网络请求、SDK 调用或模型访问。
`src/scripted-engine.js` 中的 `ScriptedEngine` 是一个确定性的脚本化假引擎：

- 按预置脚本返回 token 块与 `finishReason`；
- 记录每次 `generate` / `continueStream` / `regenerate` 调用，便于断言调用次数；
- 所有测试均通过依赖注入使用该假引擎，替换为真实引擎只需实现相同接口。

## 线协议（仅用于本项目测试）

- 普通文本直接下发给客户端；
- 工具调用以帧包裹：`<<<TOOL_CALL[ <JSON 负载> ]>>>`；
- 帧标记本身不计入内容偏移，也不会下发给客户端。

### 三套偏移空间

- `contentIndex`：已接受的内容字符序号（文本 + 帧内 JSON），帧间连续；
- `textOffset`：仅统计已下发文本字符，用作客户端 ACK 偏移；
- `rawIndex`：底层原始 token 流位置，可由 `getRawPrefixUntilContentIndex` 反查，
  用于构造发给引擎的续传前缀。

## 模块结构

- `src/json-scanner.js`：增量 JSON 结构扫描器。逐字符跟踪字符串/转义、括号深度、
  字面量完整性与容器分隔符状态，输出 `valid`、`complete`、`safeIndex`、`errorIndex`。
  `safeIndex` 指向最后一个完整 JSON token，`errorIndex` 指向首个非法字符。
- `src/streaming-parser.js`：流式解析器。识别跨 token 分片的帧标记，维护文本/JSON
  状态机、token 日志、工具调用帧与截断快照；支持 `end()` 后 `reopen()` 续传。
- `src/continuation-planner.js`：续传规划器。纯决策逻辑，输出
  `continue` / `regenerate` / `reject` / `complete`，并附带可续传上下文、
  重生成范围、工具调用状态、客户端重放窗口与重复风险评级。
- `src/attempt-store.js`：attempt 存储与幂等键管理，记录工具执行次数以断言不重复执行。
- `src/streaming-session.js`：会话编排器，串联解析器、规划器与注入引擎，
  处理 `max_tokens` 截断、回滚重生成、重连 ACK 与取消竞争。
- `src/scripted-engine.js`：本地假引擎与 `toolFrame` 辅助函数。

## 决策语义

| 场景 | 决策 | 说明 |
| --- | --- | --- |
| 合法 JSON 前缀被截断 | `continue` | 复用前缀续传，已交付内容不重发 |
| JSON 值完整但缺结束标记 | `continue` | 仅需补齐帧结束标记 |
| JSON 后缀非法 | `regenerate` | 回滚到 `safeIndex`，只重生成丢弃区间 |
| 未闭合帧且流已结束 | `reject` | `UNCLOSED_TOOL_CALL`，帧不可执行 |
| 取消先于定稿 | `reject` | `CANCELLED` / `CANCELLED_UNCLOSED_TOOL_CALL` |
| 定稿后到达的取消 | 保留原决策 | 标记 `lateCancelIgnored`，重复风险升为 high |
| 幂等键冲突 | `reject` | `IDEMPOTENCY_KEY_CONFLICT`，原结果保留 |
| 流未结束即请求续传 | `reject` | `STREAM_NOT_FINISHED`，高重复风险 |
| 正常结束 | `complete` | 仅 `complete` 状态的工具帧可执行 |

## 重复风险

每次决策都包含 `duplicateRisk`：

- `low`：全部文本已 ACK，或 attempt 被复用且无新副作用；
- `medium`：存在未 ACK 文本，需要且仅需要重放一次；
- `high`：未闭合工具调用、幂等键冲突、迟到取消或状态仍在变化。

## 测试覆盖

`test/` 下共 39 个用例，覆盖：

- JSON 截断：字符串中断、转义、括号不匹配、尾随逗号、字面量与数字边界；
- 工具调用中断：完整帧、partial、invalid、dangling、跨 token 分片标记、多帧；
- 客户端重连：按 ACK 偏移收敛重放窗口，ACK 后不再重发；
- 取消竞争：取消先至则拒绝，迟到取消不推翻定稿，未闭合帧绝不执行；
- 幂等复用：重复请求复用原 attempt，工具调用严格只执行一次；
- 回滚重生成：从安全边界丢弃非法后缀，已交付文本不重复下发。
