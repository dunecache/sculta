/**
 * `fit-light` — fit the preview's shading rig to the reference sheet.
 *
 *   node tools/fit-light.mjs <in.glb> [--reference reference/cappy-front.png]
 *     [--passes 3] [--from '<json>'] [--write]
 *
 * `compare` splits colour error into "wrong paint" and "wrong light" badly, so
 * the two are fitted separately: this tool holds the geometry fixed and hill
 * climbs the six numbers that make up the rig (ambient level, key/fill/bounce
 * weight, exposure, and how warm the shadows are) against mean CIEDE2000 over
 * the shared silhouette. `--write` prints the winning `--light` JSON.
 */

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadScene, renderToRgba } from "./preview.mjs";
import { compare, decodePng } from "./compare.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** Parameter vector -> lighting rig. `warm` pushes the bounce/shadows towards
 *  the sheet's warm apricot shadow, `cool` lifts the sky term towards blue. */
export function rigFrom({ ambient, keyW, fillW, bounceW, exposure, warm, cool }) {
  return {
    ambient,
    ambientTint: [1, 1 - 0.28 * warm, 1 - 0.85 * warm],
    keyW,
    keyTint: [1, 1 - 0.12 * warm, 1 - 0.3 * warm],
    fillW,
    fillTint: [1 - 0.25 * cool, 1 - 0.06 * cool, 1],
    bounceW,
    bounceTint: [1, 1 - 0.3 * warm, 1 - 0.8 * warm],
    exposure,
  };
}

const START = { ambient: 0.42, keyW: 0.95, fillW: 0.28, bounceW: 0.22, exposure: 0.9, warm: 0, cool: 0 };
// Bounds keep the rig *plausible*: a flat, blown-out rig scores a hair better
// on mean ΔE but loses the sheet's form shading, and the sheet is the target.
const BOUNDS = {
  ambient: [0.3, 0.55],
  keyW: [0.55, 1.05],
  fillW: [0.05, 0.35],
  bounceW: [0.08, 0.34],
  exposure: [0.78, 1.0],
  warm: [0.0, 0.6],
  cool: [0.0, 0.35],
};
const STEP = { ambient: 0.12, keyW: 0.18, fillW: 0.12, bounceW: 0.1, exposure: 0.1, warm: 0.35, cool: 0.35 };

const clamp = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const input = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
  if (!input) throw new Error("usage: node tools/fit-light.mjs <in.glb> [--passes 3] [--write]");
  const reference = resolve(flag("reference", resolve(here, "../reference/cappy-front.png")));
  const passes = Number(flag("passes", 3));

  const scene = await loadScene(input);
  const ref = decodePng(await readFile(reference));

  const score = (p) => {
    const img = renderToRgba(scene, { view: "front", width: 720, height: 900, matte: true, light: rigFrom(p) });
    const result = compare(ref, img);
    return { cost: result.deltaE.mean, result };
  };

  const from = flag("from", null);
  let best = { ...START, ...(from ? JSON.parse(from) : {}) };
  for (const k of Object.keys(START)) if (!(k in best)) best[k] = START[k];
  let bestScore = score(best);
  console.log(`start  ΔE ${bestScore.cost.toFixed(2)}`);
  for (let pass = 0; pass < passes; pass += 1) {
    let improved = false;
    for (const k of Object.keys(START)) {
      for (const dir of [1, -1]) {
        const trial = { ...best, [k]: clamp(best[k] + dir * STEP[k] / 2 ** pass, BOUNDS[k]) };
        const s = score(trial);
        if (s.cost < bestScore.cost - 0.02) {
          best = trial;
          bestScore = s;
          improved = true;
          console.log(
            `pass ${pass}  ${k} -> ${trial[k].toFixed(3)}   ΔE ${s.cost.toFixed(2)}  IoU ${s.result.iou.toFixed(3)}`,
          );
          break;
        }
      }
    }
    if (!improved) console.log(`pass ${pass}  no improvement`);
  }
  console.log(`\nbest  ΔE ${bestScore.cost.toFixed(2)}  IoU ${bestScore.result.iou.toFixed(3)}`);
  console.log(JSON.stringify(rigFrom(best)));
  if (argv.includes("--write")) {
    console.log(`\n--light '${JSON.stringify(rigFrom(best))}'`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
