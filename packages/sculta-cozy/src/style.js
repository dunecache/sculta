/**
 * Styles, palettes and material presets.
 *
 * Palette values are display-sRGB (0..1) sampled from the approved Tinywild /
 * "Cappy's Little Forever" character sheets with a hue-bucketed median, as the
 * design reference requires ("Exact values should be sampled from approved
 * reference art and saved with the style"). They are converted to linear RGB
 * only at export time.
 */

/** @typedef {[number, number, number]} Color */

/**
 * `tinywild` palette, sampled from `reference/cappy-sheet.png`.
 * Keys are the palette names the design reference lists, plus a few
 * sampled support colours the Cappy build needs.
 */
export const TINYWILD = Object.freeze({
  orange: [0.953, 0.600, 0.294],
  cream: [0.985, 0.925, 0.845],
  peach: [0.969, 0.698, 0.525],
  pink: [0.961, 0.604, 0.549],
  leaf: [0.416, 0.545, 0.286],
  sky: [0.604, 0.820, 0.922],
  wood: [0.671, 0.518, 0.373],
  brown: [0.427, 0.259, 0.153],
  // Support colours (still sampled, used by the Cappy model).
  gold: [0.776, 0.604, 0.312],
  eye: [0.145, 0.071, 0.055],
  white: [0.965, 0.957, 0.929],
  blush: [0.973, 0.710, 0.651],
  caramel: [0.478, 0.278, 0.152],
  shade: [0.855, 0.435, 0.185],
  inner_ear: [0.949, 0.545, 0.545],
});

/** @type {Record<string, typeof TINYWILD>} */
export const PALETTES = Object.freeze({ tinywild: TINYWILD });

/**
 * Material presets from the design reference (section 7).
 * Roughness/metallic only: colour always comes from the paint stack so a part
 * can carry per-corner colour and still use a preset.
 */
export const MATERIALS = Object.freeze({
  plush: { roughness: 0.9, metallic: 0 },
  wood: { roughness: 0.75, metallic: 0 },
  clay: { roughness: 0.65, metallic: 0 },
  gloss_eye: { roughness: 0.08, metallic: 0 },
  water: { roughness: 0.15, metallic: 0 },
});

/** Triangle budgets per asset class (design reference section 10). */
export const BUDGETS = Object.freeze({
  prop: 2000,
  structure: 8000,
  character: 20000,
});

/** @param {string} name */
export function palette(name) {
  const found = PALETTES[String(name).toLowerCase()];
  if (!found) {
    throw new Error(
      `unknown style '${name}' (known: ${Object.keys(PALETTES).join(", ")})`,
    );
  }
  return found;
}

/**
 * Convert a display-sRGB colour to linear RGB (sRGB EOTF).
 * @param {Color} c
 * @returns {Color}
 */
export function toLinear(c) {
  const f = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return [f(c[0]), f(c[1]), f(c[2])];
}

/**
 * Convert linear RGB back to display sRGB (for UI swatches).
 * @param {Color} c
 * @returns {Color}
 */
export function toSrgb(c) {
  const f = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
  return [f(c[0]), f(c[1]), f(c[2])];
}

/**
 * @param {Color} c
 * @returns {string} `#rrggbb`
 */
export function hex(c) {
  const b = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return `#${[b(c[0]), b(c[1]), b(c[2])].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}
