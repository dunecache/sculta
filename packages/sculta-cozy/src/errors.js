/**
 * Cozy extension errors.
 *
 * Every diagnostic carries a stable code from the fork design reference
 * (`Sculta Fork: Design Reference`, section 10), plus the source line, the
 * part it belongs to and the value that was received.
 */

/** Stable diagnostic codes defined by the fork spec. */
export const CODES = Object.freeze({
  RANGE: "E_RANGE",
  ANCHOR_MISS: "E_ANCHOR_MISS",
  BLEND_SPLIT: "E_BLEND_SPLIT",
  COLOR_LOST: "E_COLOR_LOST",
  FLOATING: "E_FLOATING",
  BUDGET: "E_BUDGET",
});

export class CozyError extends Error {
  /**
   * @param {keyof typeof CODES} code
   * @param {string} message
   * @param {{line?: number, part?: string, received?: unknown, allowed?: string}} [ctx]
   */
  constructor(code, message, ctx = {}) {
    const where = ctx.line ? `line ${ctx.line}: ` : "";
    const part = ctx.part ? ` [${ctx.part}]` : "";
    const received =
      ctx.received === undefined ? "" : ` (received ${formatValue(ctx.received)})`;
    const allowed = ctx.allowed ? `; allowed ${ctx.allowed}` : "";
    super(`${where}${code}: ${message}${part}${received}${allowed}`);
    this.name = "CozyError";
    this.code = CODES[code] ?? code;
    this.line = ctx.line ?? null;
    this.part = ctx.part ?? null;
    this.received = ctx.received;
    this.allowed = ctx.allowed ?? null;
    /** A failed script changes nothing (spec section 10). */
    this.transactional = true;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      line: this.line,
      part: this.part,
      received: this.received,
      allowed: this.allowed,
    };
  }
}

function formatValue(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(4);
  }
  if (Array.isArray(value)) return `[${value.map(formatValue).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  if (value && typeof value === "object" && "kind" in value) return value.kind;
  return String(value);
}

/** @param {keyof typeof CODES} code */
export function fail(code, message, ctx) {
  throw new CozyError(code, message, ctx);
}
