/**
 * Attempt 存储：按 attemptId 保存每次生成尝试的决策与状态。
 * 重复请求（相同 attemptId + idempotencyKey）必须复用原结果，
 * 避免重试再次触发工具执行等副作用。
 */
export class AttemptStore {
  constructor() {
    this.attempts = new Map();
  }

  put(attempt) {
    this.attempts.set(attempt.attemptId, attempt);
  }

  get(attemptId) {
    return this.attempts.get(attemptId) || null;
  }

  has(attemptId) {
    return this.attempts.has(attemptId);
  }

  /** 记录某次工具调用已经执行，返回累计执行次数（用于断言不会重复执行）。 */
  recordExecution(attemptId, frameId) {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) {
      throw new Error(`unknown attempt: ${attemptId}`);
    }
    if (!attempt.executions) {
      attempt.executions = new Map();
    }
    const key = String(frameId);
    const count = (attempt.executions.get(key) || 0) + 1;
    attempt.executions.set(key, count);
    return count;
  }

  getExecutionCount(attemptId, frameId) {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || !attempt.executions) {
      return 0;
    }
    return attempt.executions.get(String(frameId)) || 0;
  }
}
