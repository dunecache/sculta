/**
 * The cozy build pipeline.
 *
 *   cozy source ──parse──▶ AST
 *        │                   │
 *        │              lower(pass A)  ──▶  Sculta-Pipe  ──▶  WASM kernel ─┐
 *        │                                                                │
 *        │                         resolve anchors (ray cast on real mesh)│
 *        │                                                                │
 *        └──────────────lower(pass B, resolved transforms) ──▶ kernel ────┤
 *                                                                         │
 *                                   paint stack ──▶ linear COLOR_0 ──▶ GLB ┘
 *
 * Two lowering passes are what make `anchor`/`stick`/`pair` trustworthy: the
 * first pass builds the surfaces, the second places details on measured
 * geometry instead of guessed coordinates.
 */

import { parseGlb, readParts, writeColoredGlb } from "./glb.js";
import { paintPart, shapeImplicit } from "./paint.js";
import { resolveAnchors, bbox } from "./raycast.js";
import { lower } from "./lower.js";
import { parse } from "./parse.js";
import { CozyError, CODES } from "./errors.js";
import { BUDGETS, MATERIALS } from "./style.js";

/** glTF is Y-up; cozy scripts and paint are Z-up model space. */
function toModelSpace(part) {
  const p = part.positions;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i];
    const y = p[i + 1];
    const z = p[i + 2];
    p[i] = x;
    p[i + 1] = -z;
    p[i + 2] = y;
  }
  const n = part.normals;
  for (let i = 0; i < n.length; i += 3) {
    const x = n[i];
    const y = n[i + 1];
    const z = n[i + 2];
    n[i] = x;
    n[i + 1] = -z;
    n[i + 2] = y;
  }
  return part;
}

function shapeForPaint(shape, line) {
  if (!shape) {
    throw new CozyError(CODES.RANGE, "paint_region() needs an ellipsoid/capsule/rbox shape", { line });
  }
  if (shape.shape === "ellipsoid") {
    const args = shape.evaluated;
    return {
      shape: "ellipsoid",
      center: args.at ?? [0, 0, 0],
      radii: [args.rx, args.ry, args.rz],
    };
  }
  if (shape.shape === "capsule") {
    const args = shape.evaluated;
    return { shape: "capsule", p0: args.p0, p1: args.p1, radius: args.r0 };
  }
  if (shape.shape === "rbox") {
    const args = shape.evaluated;
    return {
      shape: "rbox",
      center: args.at ?? [0, 0, 0],
      size: [args.sx, args.sy, args.sz],
      radius: args.r ?? 0,
    };
  }
  return shapeImplicit(shape);
}

/**
 * Build a cozy script into a coloured GLB.
 *
 * @param {string} source
 * @param {{
 *   engine?: any,
 *   wasm?: any,
 *   params?: Record<string, number>,
 *   budget?: "prop"|"structure"|"character"|number,
 *   strict?: boolean,
 *   lint?: boolean,
 * }} [opts]
 */
export async function buildCozy(source, opts = {}) {
  const started = now();
  const ast = parse(source);
  const engine = await resolveEngine(opts);
  const budget = typeof opts.budget === "number" ? opts.budget : BUDGETS[opts.budget ?? "character"];

  // ---- pass A: pure geometry, details left in local position -------------
  const passA = lower(ast, { params: opts.params, budget: opts.budget });
  const sceneA = await evaluate(engine, passA.code, opts);
  const partsA = sceneA.parts.map(toModelSpace);

  // ---- anchors measured on the real surface -----------------------------
  const { anchors, transforms } = resolveAnchors(passA, partsA);

  // ---- pass B: same topology, details placed by measured anchors --------
  const passB = lower(ast, {
    params: opts.params,
    budget: opts.budget,
    transforms,
    resolvedAnchors: anchors,
  });
  const sceneB = transformsUnchanged(transforms)
    ? { parts: partsA, observation: sceneA.observation }
    : await evaluate(engine, passB.code, opts);
  const parts = transformsUnchanged(transforms) ? partsA : sceneB.parts.map(toModelSpace);

  // ---- paint + export ---------------------------------------------------
  const lowered = passB;
  const byEmitted = new Map(lowered.parts.map((record) => [record.emitted, record]));
  const colors = new Map();
  const materials = new Map();
  for (const part of parts) {
    const record = byEmitted.get(part.name);
    if (!record) continue;
    const ops = record.paint.map((op) => {
      if (op.op !== "region") return op;
      return { ...op, shape: shapeForPaint(op.shape, op.line) };
    });
    colors.set(part.name, paintPart(part, ops));
    materials.set(part.name, {
      name: (record.material ?? { name: "plush" }).name,
      roughness: (record.material ?? MATERIALS.plush).roughness,
      metallic: (record.material ?? MATERIALS.plush).metallic,
    });
  }
  const glb = writeColoredGlb(sceneB.raw ?? sceneA.raw, colors, materials);

  // ---- validation (spec section 10) -------------------------------------
  const warnings = [...lowered.warnings];
  const observation = (transformsUnchanged(transforms) ? sceneA : sceneB).observation;
  validate({ lowered, parts, observation, budget, warnings, ast });

  const allBounds = combinedBounds(parts);
  const stats = {
    parts: parts.length,
    tris: parts.reduce((sum, part) => sum + part.triangleCount, 0),
    verts: parts.reduce((sum, part) => sum + part.vertexCount, 0),
    anchors: anchors.size,
    ms: Math.round(now() - started),
    passes: transformsUnchanged(transforms) ? 1 : 2,
    budget,
  };
  return {
    glb,
    code: lowered.code,
    geometryCode: lowered.geometryCode,
    style: lowered.style,
    palette: lowered.palette,
    parts: lowered.parts.map((record) => {
      const part = parts.find((p) => p.name === record.emitted);
      return {
        name: record.name,
        emitted: record.emitted,
        line: record.line,
        tris: part?.triangleCount ?? 0,
        verts: part?.vertexCount ?? 0,
        paint: record.paint.length,
        material: (record.material ?? { name: "plush" }).name,
        temp: record.temp,
      };
    }),
    anchors: Object.fromEntries(
      [...anchors.entries()].map(([, value]) => [value.name, value]),
    ),
    transforms,
    stats,
    warnings,
    bounds: allBounds,
    lint: sceneB.observation?.text ?? sceneA.observation?.text ?? "",
    observation,
  };
}

function transformsUnchanged(transforms) {
  return Object.keys(transforms).length === 0;
}

function now() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

async function resolveEngine(opts) {
  if (opts.engine) return opts.engine;
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  if (isNode && opts.wasm == null) {
    // Node/Bun/Deno: the main entry registers a local-file loader for the
    // bundled `wasm/sculta.wasm`. Kept as a runtime specifier so browser
    // bundles never pull the Node entry (and its wasm URL) in.
    const nodeEntry = ["../", "../", "../", "lib/index.mjs"].join("");
    const { loadSculta } = await import(/* @vite-ignore */ nodeEntry);
    return loadSculta();
  }
  const { loadSculta } = await import("../../../lib/edge.mjs");
  return loadSculta(opts.wasm);
}

/**
 * Evaluate upstream code in a throwaway session and read the scene GLB.
 * @param {any} engine
 * @param {string} code
 */
async function evaluate(engine, code, opts) {
  const session = engine.createSession();
  try {
    const observation = session.eval(code, { strict: opts.strict !== false });
    if (!observation.ok) {
      throw new CozyError("E_KERNEL", `upstream Sculta rejected the lowered script:\n${observation.text}`, {});
    }
    const bytes = session.exportSceneBytes("glb");
    const raw = parseGlb(bytes);
    const parts = readParts(raw);
    return { parts, raw, observation };
  } catch (error) {
    if (error instanceof CozyError) throw error;
    error.message = `upstream Sculta rejected the lowered script: ${error.message}\n--- lowered ---\n${code}`;
    throw error;
  } finally {
    session.free();
  }
}

function combinedBounds(parts) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const part of parts) {
    const box = bbox(part);
    for (let a = 0; a < 3; a += 1) {
      if (box.min[a] < min[a]) min[a] = box.min[a];
      if (box.max[a] > max[a]) max[a] = box.max[a];
    }
  }
  if (!Number.isFinite(min[0])) {
    return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], center: [0, 0, 0] };
  }
  return {
    min,
    max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
  };
}

/**
 * Spec section 10 checks. A failed script changes nothing: every check here
 * throws before the caller can consume the GLB.
 */
function validate({ lowered, parts, observation, budget, warnings, ast }) {
  const byName = new Map(parts.map((part) => [part.name, part]));
  const inv = observation?.parts ?? {};

  // E_BLEND_SPLIT — a blend must stay one connected piece.
  for (const record of lowered.parts) {
    if (!record.blended) continue;
    const invariants = inv[record.emitted];
    if (invariants && invariants.components > 1) {
      throw new CozyError(
        CODES.BLEND_SPLIT,
        `blend('${record.name}') produced ${invariants.components} disconnected pieces`,
        { line: record.line, part: record.name, received: invariants.components, allowed: "1" },
      );
    }
  }

  // E_COLOR_LOST — a painted part that never reached the scene.
  for (const record of lowered.parts) {
    if (record.temp || !record.paint.length) continue;
    if (!byName.has(record.emitted)) {
      throw new CozyError(
        CODES.COLOR_LOST,
        `painted part '${record.name}' is missing from the exported scene`,
        { line: record.line, part: record.name },
      );
    }
  }

  // E_BUDGET — triangle ceiling per asset class.
  const tris = parts.reduce((sum, part) => sum + part.triangleCount, 0);
  if (tris > budget) {
    throw new CozyError(CODES.BUDGET, `scene exceeds the triangle budget`, {
      received: `${tris} triangles`,
      allowed: `<= ${budget} (coarsen segs/rings or even_mesh)`,
    });
  }
  if (tris > budget * 0.9) {
    warnings.push(`near budget: ${tris}/${budget} triangles`);
  }

  // E_FLOATING — every part touches the ground or another part.
  const boxes = parts.map((part) => ({ name: part.name, box: bbox(part) }));
  for (const { name, box } of boxes) {
    if (box.min[2] <= 2e-3) continue;
    const touched = boxes.some((other) => {
      if (other.name === name) return false;
      return bboxDistance(box, other.box) <= 2e-3;
    });
    if (!touched) {
      throw new CozyError(CODES.FLOATING, `part floats: it touches neither z=0 nor its assembly`, {
        part: name,
        received: `min z = ${box.min[2].toFixed(3)}`,
        allowed: "touching z=0 or an overlapping part",
      });
    }
  }

  // Warnings: left/right asymmetry of `.pair()` details (spec section 10).
  const paired = new Map();
  for (const record of lowered.parts) {
    const match = /^(.*)_(l|r)$/.exec(record.name);
    if (match) {
      paired.set(match[1], paired.get(match[1]) ?? []);
      paired.get(match[1]).push(record);
    }
  }
  for (const [stem, records] of paired) {
    if (records.length !== 2) continue;
    const [a, b] = records.map((r) => byName.get(r.emitted)).filter(Boolean);
    if (!a || !b) continue;
    const ba = bbox(a);
    const bb = bbox(b);
    const dx = Math.abs(ba.center[0] + bb.center[0]);
    const dy = Math.abs(ba.center[1] - bb.center[1]);
    const dz = Math.abs(ba.center[2] - bb.center[2]);
    if (dx > 3e-3 || dy > 3e-3 || dz > 3e-3) {
      warnings.push(`asymmetry in '${stem}' pair: off by (${dx.toFixed(3)}, ${dy.toFixed(3)}, ${dz.toFixed(3)})`);
    }
  }
  void ast;
}

function bboxDistance(a, b) {
  let sum = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    const d = Math.max(a.min[axis] - b.max[axis], b.min[axis] - a.max[axis], 0);
    sum += d * d;
  }
  return Math.sqrt(sum);
}
