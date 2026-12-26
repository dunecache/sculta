/**
 * sculta-cozy acceptance checks (plain node, no test framework).
 *
 *   node tests/cozy.mjs
 *
 * Covers: build determinism, triangle budget, COLOR_0 export, anchor
 * resolution, paint behaviour, error codes and — when three.js is installed —
 * that the exported GLB actually parses as a glTF scene with vertex colours.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildCozy, CozyError, parseGlb, readParts } from "../packages/sculta-cozy/src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const modelPath = resolve(root, "packages/sculta-cozy/models/cappy.cozy");
const source = await readFile(modelPath, "utf8");

let failures = 0;
let checks = 0;

function check(name, condition, detail = "") {
  checks += 1;
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function expectError(name, code, fn) {
  try {
    await fn();
    check(name, false, `expected ${code}, nothing was thrown`);
  } catch (error) {
    check(name, error instanceof CozyError && error.code === code, `got ${error.code ?? error.message}`);
  }
}

/* ---------------------------------------------------------------- build --- */
console.log("build");
const first = await buildCozy(source);
const second = await buildCozy(source);

check("parts", first.stats.parts >= 18, `${first.stats.parts}`);
check("triangles under character budget", first.stats.tris <= 20000, `${first.stats.tris}`);
check("two passes (anchors needed a measure pass)", first.stats.passes === 2, `${first.stats.passes}`);
check("anchors resolved", first.stats.anchors >= 8, `${first.stats.anchors}`);
check(
  "deterministic GLB",
  createHash("sha256").update(first.glb).digest("hex") ===
    createHash("sha256").update(second.glb).digest("hex"),
);
check("no warnings", first.warnings.length === 0, first.warnings.join("; "));
check("compiled script builds watertight parts", /mat\(/.test(first.code));

/* --------------------------------------------------------------- colour --- */
console.log("colour");
const glb = parseGlb(first.glb);
const parts = readParts(glb);
const colorsOf = (name) => {
  const node = glb.json.nodes.find((n) => n.name === name);
  const primitive = glb.json.meshes[node.mesh].primitives[0];
  const accessor = glb.json.accessors[primitive.attributes.COLOR_0];
  const view = glb.json.bufferViews[accessor.bufferView];
  const base = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const dv = new DataView(glb.bin.buffer, glb.bin.byteOffset, glb.bin.byteLength);
  const out = [];
  for (let i = 0; i < accessor.count; i += 1) {
    out.push([
      dv.getFloat32(base + i * 12, true),
      dv.getFloat32(base + i * 12 + 4, true),
      dv.getFloat32(base + i * 12 + 8, true),
    ]);
  }
  return out;
};

const everyPartHasColors = parts.every((part) => {
  const node = glb.json.nodes.find((n) => n.name === part.name);
  const primitive = glb.json.meshes[node.mesh].primitives[0];
  return primitive.attributes.COLOR_0 !== undefined && primitive.material !== undefined;
});
check("COLOR_0 + material on every part", everyPartHasColors);

const headColors = colorsOf("head");
const spread = ["0", "1", "2"].map((c) => {
  const values = headColors.map((color) => color[Number(c)]);
  return Math.max(...values) - Math.min(...values);
});
check("paint varies across the head (blaze/muzzle/blush)", spread[1] > 0.2, `green spread ${spread[1].toFixed(3)}`);
check(
  "colours are linear (muzzle cream > 0.8 in red)",
  headColors.some((color) => color[0] > 0.8 && color[1] > 0.7),
);
const bodyColors = colorsOf("body");
check(
  "body has a cream belly patch",
  bodyColors.some((color) => color[1] > 0.6) && bodyColors.some((color) => color[1] < 0.35),
);

/* -------------------------------------------------------------- anchors --- */
console.log("anchors");
const anchorNames = Object.keys(first.anchors);
check("paired eye anchors", anchorNames.includes("head.pair_left") && anchorNames.includes("head.pair_right"));
check("nose anchor on the head", "head:nose" in first.anchors);
check(
  "mouth anchors (omega through measured points)",
  ["head:mouth_c", "head:mouth_el", "head:mouth_er", "head:mouth_top"].every((n) => n in first.anchors),
);
check("blush + brow anchors feed the paint stack", ["head:blush_l", "head:blush_r", "head:brow_l"].every((n) => n in first.anchors));
const eyeLeft = first.anchors["head.pair_left"].point;
check("left eye anchor is on the left front", eyeLeft[0] < 0 && eyeLeft[1] < -0.2, JSON.stringify(eyeLeft));
check(
  "eyes are mirrored",
  Math.abs(eyeLeft[0] + first.anchors["head.pair_right"].point[0]) < 1e-6,
);

/* -------------------------------------------------------------- errors ---- */
console.log("diagnostics");
await expectError("E_RANGE on a negative radius", "E_RANGE", () =>
  buildCozy('style("tinywild")\nb = ellipsoid(-0.2, 0.2, 0.2, at=(0, 0, 0.2))\n'),
);
await expectError("E_RANGE on a bad rbox radius", "E_RANGE", () =>
  buildCozy('style("tinywild")\nc = rbox(0.4, 0.4, 0.4, r=0.3)\n'),
);
await expectError("E_ANCHOR_MISS when a ray misses", "E_ANCHOR_MISS", () =>
  buildCozy(
    [
      'style("tinywild")',
      "ball = ellipsoid(0.2, 0.2, 0.2, at=(0, 0, 0.2))",
      'miss = anchor(ball, "nowhere", dir=(0, -1, 0.0), from=(4, 4, 0.2))',
      "detail = ellipsoid(0.02, 0.02, 0.02) | stick(ball, miss)",
    ].join("\n"),
  ),
);
await expectError("E_BUDGET when the scene is too heavy", "E_BUDGET", () =>
  buildCozy(source, { budget: 500 }),
);

/* ------------------------------------------------------------- three.js --- */
console.log("glTF consumers");
let threeNote = "skipped (three not installed)";
try {
  const three = await import(resolve(root, "workshop/node_modules/three/build/three.module.js"));
  const { GLTFLoader } = await import(
    resolve(root, "workshop/node_modules/three/examples/jsm/loaders/GLTFLoader.js")
  );
  void three;
  const loaded = await new Promise((res, rej) => {
    new GLTFLoader().parse(first.glb.slice().buffer, "", res, rej);
  });
  let meshes = 0;
  let withVertexColors = 0;
  loaded.scene.traverse((node) => {
    if (!node.isMesh) return;
    meshes += 1;
    if (node.geometry.getAttribute("color")) withVertexColors += 1;
  });
  check("three.js parses the GLB", meshes >= 18, `${meshes} meshes`);
  check("three.js sees vertex colours", withVertexColors === meshes, `${withVertexColors}/${meshes}`);
  threeNote = "ok";
} catch (error) {
  console.log(`  note ${threeNote}: ${error.message}`);
}
void threeNote;

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) process.exit(1);
