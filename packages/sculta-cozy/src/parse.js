/**
 * Cozy source language: tokenizer + parser.
 *
 * The dialect is Sculta-Pipe's statement/pipeline shape plus the fork's
 * additions (`style`, soft primitives, shape operators, anchors, paint). It is
 * deliberately a superset-free *front end*: it parses to an AST that
 * `lower.js` compiles down to plain upstream Sculta-Pipe.
 */

const PUNCT = new Set(["(", ")", "[", "]", ",", "=", "|", "+", "-", "*", "/", ".", ":", ">", "<"]);

/**
 * @param {string} source
 * @returns {{type: string, value: string|number, line: number}[]}
 */
export function tokenize(source) {
  /** @type {{type: string, value: string|number, line: number}[]} */
  const out = [];
  let i = 0;
  let line = 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let text = "";
      while (j < source.length && source[j] !== quote) {
        if (source[j] === "\\" && j + 1 < source.length) {
          text += source[j + 1];
          j += 2;
          continue;
        }
        if (source[j] === "\n") {
          throw new SyntaxError(`line ${line}: unterminated string`);
        }
        text += source[j];
        j += 1;
      }
      if (j >= source.length) throw new SyntaxError(`line ${line}: unterminated string`);
      out.push({ type: "str", value: text, line });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      let j = i;
      while (j < source.length && /[0-9._eE]/.test(source[j])) {
        // exponent sign, e.g. 1e-3
        if ((source[j] === "e" || source[j] === "E") && /[+-]/.test(source[j + 1] ?? "")) j += 1;
        j += 1;
      }
      const raw = source.slice(i, j).replace(/_/g, "");
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new SyntaxError(`line ${line}: bad number '${raw}'`);
      out.push({ type: "num", value, line });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < source.length && /[A-Za-z0-9_]/.test(source[j])) j += 1;
      out.push({ type: "ident", value: source.slice(i, j), line });
      i = j;
      continue;
    }
    if (PUNCT.has(ch)) {
      out.push({ type: "punct", value: ch, line });
      i += 1;
      continue;
    }
    throw new SyntaxError(`line ${line}: unexpected character '${ch}'`);
  }
  out.push({ type: "eof", value: "", line });
  return out;
}

class Parser {
  /** @param {ReturnType<typeof tokenize>} tokens */
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }

  peek(offset = 0) {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  next() {
    const tok = this.tokens[this.pos];
    this.pos += 1;
    return tok;
  }

  /** @param {string} value */
  at(value) {
    const tok = this.peek();
    return (tok.type === "punct" || tok.type === "ident") && tok.value === value;
  }

  eat(value) {
    if (this.at(value)) {
      this.next();
      return true;
    }
    return false;
  }

  expect(value) {
    if (!this.at(value)) {
      const tok = this.peek();
      throw new SyntaxError(`line ${tok.line}: expected '${value}' but found '${tok.value}'`);
    }
    return this.next();
  }

  expectIdent() {
    const tok = this.next();
    if (tok.type !== "ident") {
      throw new SyntaxError(`line ${tok.line}: expected a name but found '${tok.value}'`);
    }
    return tok;
  }

  parseScript() {
    /** @type {any[]} */
    const statements = [];
    while (this.peek().type !== "eof") {
      statements.push(this.parseStatement());
    }
    return { type: "script", statements };
  }

  parseStatement() {
    const tok = this.peek();
    // style("tinywild")
    if (tok.type === "ident" && tok.value === "style" && this.peek(1).value === "(") {
      const call = this.parseCall();
      const arg = call.args[0]?.value;
      return { type: "style", name: arg?.value ?? null, line: tok.line };
    }
    if (tok.type === "ident" && this.peek(1).value === "=") {
      this.next();
      this.next();
      return { type: "assign", name: tok.value, expr: this.parsePipeline(), line: tok.line };
    }
    // bare expression statement (e.g. `assert ...` or a side-effect call)
    return { type: "expr", expr: this.parsePipeline(), line: tok.line };
  }

  parsePipeline() {
    const head = this.parsePrimary();
    /** @type {any[]} */
    const ops = [];
    while (this.eat("|")) {
      ops.push(this.parsePrimary());
    }
    return { type: "pipeline", head, ops, line: head.line };
  }

  parsePrimary() {
    return this.parseExpr();
  }

  parseArgs() {
    this.expect("(");
    /** @type {any[]} */
    const args = [];
    if (this.eat(")")) return args;
    while (true) {
      let name = null;
      if (this.peek().type === "ident" && this.peek(1).value === "=") {
        name = String(this.next().value);
        this.next();
      }
      const value = this.parseExpr();
      args.push({ name, value, line: value.line });
      if (this.eat(",")) {
        if (this.at(")")) break; // trailing comma
        continue;
      }
      break;
    }
    this.expect(")");
    return args;
  }

  parseCall() {
    const nameTok = this.expectIdent();
    const args = this.parseArgs();
    return { type: "call", name: nameTok.value, args, line: nameTok.line };
  }

  parseExpr() {
    return this.parseAdditive();
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    while (this.at("+") || this.at("-")) {
      const op = String(this.next().value);
      const right = this.parseMultiplicative();
      left = { type: "bin", op, left, right, line: left.line };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    while (this.at("*") || this.at("/")) {
      const op = String(this.next().value);
      const right = this.parseUnary();
      left = { type: "bin", op, left, right, line: left.line };
    }
    return left;
  }

  parseUnary() {
    if (this.at("-")) {
      const tok = this.next();
      return { type: "neg", arg: this.parseUnary(), line: tok.line };
    }
    return this.parseAtom();
  }

  parseAtom() {
    const tok = this.peek();
    if (tok.type === "num") {
      this.next();
      return { type: "num", value: tok.value, line: tok.line };
    }
    if (tok.type === "str") {
      this.next();
      return { type: "str", value: tok.value, line: tok.line };
    }
    if (this.at("(")) {
      this.next();
      const first = this.parseExpr();
      if (this.eat(",")) {
        /** @type {any[]} */
        const items = [first];
        while (true) {
          items.push(this.parseExpr());
          if (!this.eat(",")) break;
        }
        this.expect(")");
        return { type: "vec", items, line: tok.line };
      }
      this.expect(")");
      return first;
    }
    if (this.at("[")) {
      this.next();
      /** @type {any[]} */
      const items = [];
      if (!this.at("]")) {
        while (true) {
          items.push(this.parseExpr());
          if (!this.eat(",")) break;
        }
      }
      this.expect("]");
      return { type: "list", items, line: tok.line };
    }
    if (tok.type === "ident") {
      // call, or reference with optional attribute chain (`eyes.left`)
      if (this.peek(1).value === "(") return this.parseCall();
      this.next();
      let attr = null;
      while (this.eat(".")) {
        const prop = this.expectIdent();
        attr = attr ? `${attr}.${prop.value}` : String(prop.value);
      }
      return { type: "ref", name: tok.value, attr, line: tok.line };
    }
    throw new SyntaxError(`line ${tok.line}: unexpected token '${tok.value}'`);
  }
}

/** @param {string} source */
export function parse(source) {
  return new Parser(tokenize(source)).parseScript();
}
