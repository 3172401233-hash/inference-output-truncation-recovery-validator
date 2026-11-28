/**
 * 增量 JSON 结构扫描器：逐字符判断字符串/转义、括号深度、字面量完整性，
 * 并记录“最后一个完整结构边界”，用于截断恢复与最小重生成范围计算。
 * 不抛异常，任何非法字符都会把 valid 置为 false 并记录首个错误位置。
 */
export class JsonScanner {
  constructor() {
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.stack = [];
    this.valid = true;
    this.errorIndex = -1;
    this.safeIndex = -1;
    this.complete = false;
    this.topStarted = false;
    this.literal = '';
    this.literalStart = -1;
    this.pendingSeparator = false;
  }

  accept(char, index) {
    if (!this.valid) {
      return;
    }
    if (this.inString) {
      if (this.escaped) {
        this.escaped = false;
      } else if (char === '\\') {
        this.escaped = true;
      } else if (char === '"') {
        this.inString = false;
        this.safeIndex = index;
        if (this.depth === 0) {
          this.complete = true;
        }
      }
      return;
    }

    if (char === '"') {
      if (!this.topStarted) {
        this.topStarted = true;
      }
      if (this.literal) {
        this.#invalidate(index);
        return;
      }
      this.inString = true;
      this.pendingSeparator = false;
      return;
    }
    if (char === '{' || char === '[') {
      if (this.literal) {
        this.#invalidate(index);
        return;
      }
      if (!this.topStarted) {
        this.topStarted = true;
      }
      this.stack.push(char);
      this.depth += 1;
      this.safeIndex = index;
      this.pendingSeparator = false;
      return;
    }
    if (char === '}' || char === ']') {
      if (this.literal) {
        const numberOk = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(this.literal);
        if (!numberOk) {
          this.#invalidate(index);
          return;
        }
        this.literal = '';
      }
      const opening = this.stack.pop();
      const matched =
        (char === '}' && opening === '{') || (char === ']' && opening === '[');
      if (!matched) {
        this.#invalidate(index);
        return;
      }
      if (this.pendingSeparator) {
        this.#invalidate(index);
        return;
      }
      this.depth -= 1;
      this.safeIndex = index;
      if (this.depth === 0) {
        this.complete = true;
      }
      return;
    }
    if (char === ':' || char === ',') {
      if (this.literal) {
        if (char === ':' || this.depth === 0) {
          this.#invalidate(index);
          return;
        }
        const numberOk = /^-?(0|[1-9][0-9]*)(\.[0-9]*)?([eE][+-]?[0-9]*)?$/.test(this.literal);
        if (!numberOk) {
          this.#invalidate(index);
          return;
        }
        this.literal = '';
        this.pendingSeparator = char === ',';
        return;
      }
      if (this.depth === 0) {
        this.#invalidate(index);
        return;
      }
      this.pendingSeparator = char === ',';
      return;
    }
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (this.literal) {
        return;
      }
      if (this.topStarted) {
        this.safeIndex = index;
      }
      return;
    }
    if (this.literal) {
      this.#extendLiteral(char, index);
      return;
    }
    if (this.depth === 0) {
      if (this.topStarted) {
        this.#invalidate(index);
        return;
      }
      if ('tfn'.includes(char)) {
        this.literal = char;
        this.literalStart = index;
        this.topStarted = true;
        this.pendingSeparator = false;
        return;
      }
      if (char === '-' || (char >= '0' && char <= '9')) {
        this.literal = char;
        this.literalStart = index;
        this.topStarted = true;
        this.pendingSeparator = false;
        return;
      }
      this.#invalidate(index);
      return;
    }
    this.pendingSeparator = false;
    this.literal = char;
  }

  end(lastIndex) {
    if (!this.valid) {
      return { valid: false, complete: false, safeIndex: this.safeIndex, errorIndex: this.errorIndex };
    }
    if (this.inString || this.escaped) {
      return { valid: true, complete: false, safeIndex: this.safeIndex, errorIndex: -1 };
    }
    if (this.literal) {
      const finished =
        this.literal === 'true' ||
        this.literal === 'false' ||
        this.literal === 'null' ||
        /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(this.literal);
      if (finished) {
        this.safeIndex = lastIndex;
        if (this.depth === 0) {
          this.complete = true;
        }
        return { valid: true, complete: this.complete, safeIndex: this.safeIndex, errorIndex: -1 };
      }
      return { valid: true, complete: false, safeIndex: this.safeIndex, errorIndex: -1 };
    }
    if (this.depth > 0) {
      return { valid: true, complete: false, safeIndex: this.safeIndex, errorIndex: -1 };
    }
    if (this.complete) {
      return { valid: true, complete: true, safeIndex: lastIndex, errorIndex: -1 };
    }
    return { valid: false, complete: false, safeIndex: this.safeIndex, errorIndex: lastIndex };
  }

  #extendLiteral(char, index) {
    const candidates = ['true', 'false', 'null'];
    if (candidates.some((word) => word.startsWith(this.literal))) {
      const next = this.literal + char;
      if (!candidates.some((word) => word.startsWith(next))) {
        this.#invalidate(index);
        return;
      }
      this.literal = next;
      if (candidates.includes(this.literal)) {
        this.safeIndex = index;
        this.literal = '';
      }
      if (candidates.includes(next) && this.depth === 0) {
        this.complete = true;
      }
      return;
    }
    if (/[0-9eE+\-.]/.test(char)) {
      this.literal += char;
      return;
    }
    this.#invalidate(index);
  }

  #invalidate(index) {
    this.valid = false;
    this.errorIndex = index;
  }
}
