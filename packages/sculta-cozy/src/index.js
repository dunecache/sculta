/**
 * sculta-cozy — the stylized-character extension layer for Sculta.
 *
 * Public surface:
 *   buildCozy(source, opts)  -> { glb, code, parts, anchors, stats, warnings }
 *   parse(source), lower(ast) -> compiler internals (used by tests/tools)
 *   PALETTES / MATERIALS / BUDGETS / toLinear / hex -> style helpers
 *   CozyError / CODES -> E_* diagnostics from the fork spec
 *
 * The module is dependency-free ESM so the same code runs in Node, in a
 * Web Worker and in the browser (the workshop does exactly that).
 */

export { buildCozy } from "./build.js";
export { parse, tokenize } from "./parse.js";
export { lower, fmt, normalToEuler } from "./lower.js";
export { PALETTES, MATERIALS, BUDGETS, toLinear, toSrgb, hex } from "./style.js";
export { CozyError, CODES } from "./errors.js";
export { parseGlb, readParts, writeColoredGlb } from "./glb.js";
export { paintPart } from "./paint.js";
export { resolveAnchors, raycastPart } from "./raycast.js";

/** Version of the extension layer (independent of the Sculta kernel version). */
export const COZY_VERSION = "0.1.0";
