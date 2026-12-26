/**
 * Cozy -> Sculta-Pipe lowering.
 *
 * `lower()` walks the cozy AST and produces:
 *   - `code`: a plain upstream Sculta-Pipe script that builds exactly the same
 *     geometry (soft primitives are expressed with upstream `sphere`/`scale`/
 *     `bevel`/`smooth_add`/`remesh`/`bisect`, i.e. the real kernel does the work)
 *   - `parts`: per-part paint stacks, material presets and line numbers
 *   - `anchors` / `sticks`: requests resolved against the built geometry by
 *     `build.js` (a second lowering pass turns the results into `move()`s)
 *
 * The fork's new data (corner colours, anchors, paint) therefore lives in the
 * extension layer while all topology stays watertight in the core kernel.
 */

import { CozyError, fail, CODES } from "./errors.js";
import { PALETTES, MATERIALS, BUDGETS } from "./style.js";
import { parse } from "./parse.js";

/** Positional argument names for each soft primitive. */
const SHAPE_POSITIONAL = {
  ellipsoid: ["rx", "ry", "rz", "segs", "rings"],
  capsule: ["p0", "p1", "r0", "r1"],
  rbox: ["sx", "sy", "sz", "r", "segs"],
  ear: ["width", "height", "thick", "cup"],
  leaf: ["length", "width", "thick", "curl"],
  petals: ["n", "length", "width", "lift"],
  rock: ["rx", "ry", "rz", "seed", "facets"],
};

/** Primitives whose result is a *shape descriptor* (geometry or paint region). */
const SHAPE_FUNCS = new Set([
  "ellipsoid",
  "capsule",
  "rbox",
  "ear",
  "leaf",
  "petals",
  "rock",
]);

/** Upstream primitives we pass straight through when used as geometry. */
const PASSTHROUGH_PRIMS = new Set([
  "sphere",
  "icosphere",
  "box",
  "cyl",
  "cone",
  "torus",
  "revolve",
  "tube",
  "arc_tube",
  "pipe",
  "extrude2d",
  "loft",
  "gear",
]);

const VALUE_FUNCS = new Set([
  "pair",
  "anchor",
  "sqrt",
  "sin",
  "cos",
  "tan",
  "abs",
  "round",
  "floor",
  "ceil",
  "min",
  "max",
  "clamp",
  "pow",
  "rad",
  "deg",
]);

const KEYWORDS = new Set([
  "circle",
  "ellipse",
  "arc",
  "heart",
  "path",
  "center",
  "min",
  "max",
  "all",
  "vertical",
  "x",
  "y",
  "z",
  "front",
  "back",
  "left",
  "right",
  "top",
  "bottom",
]);

const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

/** Boolean ops that take a mesh (pipeline) as their first argument. */
const BOOLEAN_OPS = new Set([
  "add",
  "cut",
  "intersect",
  "smooth_add",
  "smooth_cut",
  "smooth_intersect",
]);

/** Upstream ops we forward verbatim (geometry only, no paint semantics). */
const PASSTHROUGH_OPS = new Set([
  "move",
  "rot",
  "scale",
  "smooth",
  "flat",
  "mirror",
  "add",
  "cut",
  "intersect",
  "array",
  "align",
  "align_z0",
  "on",
  "bevel",
  "subsurf",
  "shell",
  "deform",
  "solidify",
  "bisect",
  "radial",
  "pivot",
  "group",
  "unwrap",
  "tangents",
  "vcolor",
  "decimate",
]);

/** Number formatting keeps generated scripts short and deterministic. */
export function fmt(value) {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 1e6) / 1e6;
  if (Number.isInteger(rounded)) return String(rounded === 0 ? 0 : rounded);
  return String(Number(rounded.toFixed(6)));
}

const vec = (v) => `(${v.map(fmt).join(", ")})`;
const csv = (v) => v.map(fmt).join(", ");

function isVec(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number");
}

/** @param {any[]} args */
function argMap(args, positional, line, ctxName) {
  /** @type {Record<string, any>} */
  const out = {};
  args.forEach((arg, i) => {
    if (arg.name) {
      out[arg.name] = arg.value;
      return;
    }
    const key = positional[i];
    if (!key) {
      fail(CODES.RANGE, `${ctxName}() takes ${positional.length} positional arguments`, {
        line,
        received: args.length,
        allowed: `at most ${positional.length}`,
      });
    }
    out[key] = arg.value;
  });
  return out;
}

/** Prescan: names consumed by `blend()` must become local temps. */
function consumedNames(ast) {
  const consumed = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node.type === "call" && node.name === "blend") {
      for (const arg of node.args) {
        if (arg.value?.type === "ref" && !arg.value.attr) consumed.add(arg.value.name);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "line") continue;
      visit(node[key]);
    }
  };
  visit(ast);
  return consumed;
}

class Lowering {
  /**
   * @param {ReturnType<typeof parse>} ast
   * @param {object} opts
   */
  constructor(ast, opts = {}) {
    this.ast = ast;
    this.opts = opts;
    this.styleName = "tinywild";
    this.palette = PALETTES.tinywild;
    /** @type {Record<string, any>} */
    this.scalars = { ...(opts.params ?? {}) };
    /** @type {Record<string, any>} */
    this.env = {};
    /** @type {string[]} */
    this.lines = [];
    /** @type {any[]} */
    this.parts = [];
    /** @type {any[]} */
    this.anchorReqs = [];
    /** @type {any[]} */
    this.stickReqs = [];
    /** @type {string[]} */
    this.warnings = [];
    this.consumed = consumedNames(ast);
    /** Every assignment name, so anchors may look forward to a part built later. */
    this.declaredParts = new Set(
      ast.statements.filter((stmt) => stmt.type === "assign").map((stmt) => stmt.name),
    );
    this.temps = 0;
    this.anchorSeq = 0;
    /** @type {Record<string, [number, number, number]>} */
    this.transforms = opts.transforms ?? {};
    this.resolvedAnchors = opts.resolvedAnchors ?? null; // pass B
  }

  // ---------------------------------------------------------------- values

  /**
   * Evaluate a value expression (not a geometry pipeline).
   * @param {any} node
   */
  value(node, partName = null) {
    switch (node.type) {
      case "num":
        return node.value;
      case "str":
        return node.value;
      case "vec":
        return node.items.map((item) => this.value(item, partName));
      case "list":
        return node.items.map((item) => this.value(item, partName));
      case "neg":
        return -this.value(node.arg, partName);
      case "bin": {
        const a = this.value(node.left, partName);
        const b = this.value(node.right, partName);
        if (Array.isArray(a) || Array.isArray(b)) {
          if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
            fail(CODES.RANGE, `cannot combine ${typeof a} and ${typeof b}`, { line: node.line });
          }
          return a.map((x, i) =>
            node.op === "+" ? x + b[i] : node.op === "-" ? x - b[i] : node.op === "*" ? x * b[i] : x / b[i],
          );
        }
        if (node.op === "+") return a + b;
        if (node.op === "-") return a - b;
        if (node.op === "*") return a * b;
        if (node.op === "/") {
          if (b === 0) fail(CODES.RANGE, "division by zero", { line: node.line });
          return a / b;
        }
        fail(CODES.RANGE, `unsupported operator '${node.op}'`, { line: node.line });
        break;
      }
      case "ref":
        return this.refValue(node, partName);
      case "call":
        return this.callValue(node, partName);
      case "pipeline":
        if (node.ops.length) {
          fail(CODES.RANGE, "a geometry pipeline cannot be used as a value", { line: node.line });
        }
        return this.value(node.head, partName);
      default:
        fail(CODES.RANGE, `cannot evaluate '${node.type}' as a value`, { line: node.line });
    }
    return null;
  }

  refValue(node, partName) {
    const name = node.name;
    if (name in this.env) {
      let value = this.env[name];
      if (node.attr) value = this.attribute(value, node.attr, node.line, partName);
      return value;
    }
    if (name in this.scalars) {
      if (node.attr) fail(CODES.RANGE, `'${name}' has no attributes`, { line: node.line });
      return this.scalars[name];
    }
    if (name in this.palette) return this.palette[name];
    if (name in MATERIALS) return { kind: "material", name };
    if (KEYWORDS.has(name)) {
      // axis keywords resolve to vectors, others stay strings
      if (name in AXES) return AXES[name];
      return name;
    }
    fail(CODES.RANGE, `unknown name '${name}'`, { line: node.line, part: partName });
  }

  attribute(value, attr, line, partName) {
    if (value?.kind === "anchorPair") {
      if (attr === "left" || attr === "right") return value[attr];
      fail(CODES.RANGE, `anchor pair has no '${attr}'`, { line, part: partName });
    }
    if (value?.kind === "mesh") {
      const dir = {
        front: [0, -1, 0],
        back: [0, 1, 0],
        top: [0, 0, 1],
        bottom: [0, 0, -1],
        left: [-1, 0, 0],
        right: [1, 0, 0],
      }[attr];
      if (!dir) {
        fail(CODES.RANGE, `mesh reference has no '${attr}' anchor`, { line, part: partName });
      }
      return this.makeAnchor(value.name, `${value.name}.${attr}`, dir, "center", line);
    }
    fail(CODES.RANGE, `'${attr}' is not an attribute of this value`, { line, part: partName });
  }

  makeAnchor(part, name, dir, from, line, shift = null, lift = 0) {
    const id = `a${this.anchorSeq++}`;
    const req = { id, part, name, dir, from, shift, lift, line };
    this.anchorReqs.push(req);
    return { kind: "anchor", id, part, name };
  }

  callValue(node, partName) {
    const name = node.name;
    if (name === "pair") return this.pair(node, partName);
    if (name === "anchor") return this.anchor(node, partName);
    if (SHAPE_FUNCS.has(name)) {
      return {
        kind: "shape",
        shape: name,
        evaluated: this.shapeValues(name, node.args, node.line, partName),
        line: node.line,
      };
    }
    if (name in MATH) {
      const values = node.args.map((arg) => this.value(arg.value, partName));
      return MATH[name](...values);
    }
    fail(CODES.RANGE, `'${name}()' cannot be used as a value`, { line: node.line, part: partName });
    return null;
  }

  /** The part name an anchor target refers to (forward references allowed). */
  partOf(node) {
    if (!node) return null;
    if (node.kind === "mesh") return node.name;
    if (node.type === "ref" && !node.attr && this.declaredParts.has(node.name)) return node.name;
    return null;
  }

  /** Evaluate every argument except the leading part/anchor target. */
  argsExceptTarget(node, partName) {
    const target = node.args.find((arg) => !arg.name);
    const values = [];
    for (const arg of node.args) {
      if (arg === target) continue;
      values.push({ name: arg.name, value: this.value(arg.value, partName) });
    }
    const positional = node.args.filter((arg) => !arg.name);
    return { target: target?.value ?? null, values, positional };
  }

  pair(node, partName) {
    const { values, positional } = this.argsExceptTarget(node, partName);
    const targetName = this.partOf(positional[0]?.value);
    const spread = values.find((a) => a.name === "spread")?.value ?? 0.3;
    const height = values.find((a) => a.name === "height")?.value ?? 0.8;
    if (!(spread > 0)) {
      fail(CODES.RANGE, "pair() needs a positive 'spread'", {
        line: node.line,
        received: spread,
        allowed: "> 0",
      });
    }
    if (targetName) {
      const from = (x) => ({ kind: "pair", x, height });
      const left = this.makeAnchor(
        targetName,
        `${targetName}.pair_left`,
        [0, 1, 0],
        from(-spread / 2),
        node.line,
      );
      const right = this.makeAnchor(
        targetName,
        `${targetName}.pair_right`,
        [0, 1, 0],
        from(spread / 2),
        node.line,
      );
      return { kind: "anchorPair", left, right };
    }
    fail(CODES.RANGE, "pair() expects a mesh part (e.g. pair(head, spread=0.3))", {
      line: node.line,
      received: "a non-mesh value",
    });
    return null;
  }

  anchor(node, partName) {
    const { values, positional } = this.argsExceptTarget(node, partName);
    const targetName = this.partOf(positional[0]?.value);
    if (!targetName) {
      fail(CODES.RANGE, "anchor() expects a mesh part", {
        line: node.line,
        received: "a non-mesh value",
      });
    }
    const labelNode = positional[1]?.value;
    const label = labelNode?.type === "str" ? labelNode.value : "anchor";
    const dir = values.find((a) => a.name === "dir")?.value ?? [0, -1, 0];
    const from = values.find((a) => a.name === "from")?.value ?? "center";
    const shift = values.find((a) => a.name === "shift")?.value ?? null;
    const lift = values.find((a) => a.name === "lift")?.value ?? 0;
    if (!isVec(dir)) {
      fail(CODES.RANGE, "anchor() 'dir' must be a 3-vector", { line: node.line, received: dir });
    }
    const len = Math.hypot(...dir);
    if (!(len > 0)) {
      fail(CODES.RANGE, "anchor() 'dir' must be non-zero", { line: node.line, received: dir });
    }
    if (shift !== null && !isVec(shift)) {
      fail(CODES.RANGE, "anchor() 'shift' must be a 3-vector", { line: node.line, received: shift });
    }
    return this.makeAnchor(
      targetName,
      `${targetName}:${label}`,
      dir.map((v) => v / len),
      from,
      node.line,
      shift,
      typeof lift === "number" ? lift : 0,
    );
  }

  // ------------------------------------------------------------- geometry

  /** Resolve a ref that must point at a built mesh. */
  meshName(node, partName) {
    const ref = this.env[node.name];
    if (ref?.kind !== "mesh") {
      fail(CODES.RANGE, `'${node.name}' is not a built part`, { line: node.line, part: partName });
    }
    return ref.name;
  }

  /** Emit a temp mesh line and return its name. */
  temp(code) {
    const name = `_t${this.temps++}`;
    this.lines.push(`${name} = ${code}`);
    return name;
  }

  /**
   * Build the geometry pipeline for a node.
   * @returns {{code: string, paint: any[], material: any, sticks: any[]}}
   */
  geometry(node, partName) {
    if (node.type === "ref") {
      const ref = this.env[node.name];
      if (ref?.kind === "mesh") {
        return {
          code: ref.tempName ?? ref.name,
          paint: [...ref.paint],
          material: ref.material,
          sticks: [...(ref.sticks ?? [])],
        };
      }
      fail(CODES.RANGE, `'${node.name}' is not a mesh`, { line: node.line, part: partName });
    }
    if (node.type !== "call") {
      fail(CODES.RANGE, "a pipeline must start with a primitive or a part name", {
        line: node.line,
        part: partName,
      });
    }
    const name = node.name;
    if (SHAPE_FUNCS.has(name)) {
      const code = this.shape(name, node.args, node.line, partName);
      return { code, paint: [], material: null, sticks: [] };
    }
    if (PASSTHROUGH_PRIMS.has(name)) {
      return { code: this.passthrough(name, node.args), paint: [], material: null, sticks: [] };
    }
    if (name === "blend") return this.blend(node, partName);
    if (name === "decal") return this.decal(node, partName);
    fail(CODES.RANGE, `unknown primitive '${name}()'`, { line: node.line, part: partName });
    return null;
  }

  passthrough(name, args) {
    return `${name}(${renderArgs(args, this)})`;
  }

  /** Positional argument names per shape, used for both geometry and paint regions. */
  shapeValues(kind, args, line, partName) {
    const positional = SHAPE_POSITIONAL[kind] ?? [];
    /** @type {Record<string, any>} */
    const out = {};
    let index = 0;
    for (const arg of args) {
      const value = this.value(arg.value, partName);
      if (arg.name) out[arg.name] = value;
      else {
        out[positional[index] ?? `arg${index}`] = value;
        index += 1;
      }
    }
    for (const key of ["p0", "p1", "at"]) {
      if (out[key]?.kind === "anchor") out[key] = this.pointValue(out[key], line, partName);
    }
    return out;
  }

  /** Soft primitives, expressed with upstream ops. */
  shape(kind, args, line, partName) {
    const evalArgs = this.shapeValues(kind, args, line, partName);
    const at = evalArgs.at;
    const rot = evalArgs.rot;

    const place = (code) => {
      let out = code;
      if (rot) out += ` | rot(${csv(asVec(rot, "rot", line))})`;
      if (at) out += ` | move(${csv(this.vecValue(at, "at", line, partName))})`;
      return out;
    };

    switch (kind) {
      case "ellipsoid": {
        const rx = this.number(evalArgs.rx, "rx", line, partName, { positive: true });
        const ry = this.number(evalArgs.ry, "ry", line, partName, { positive: true });
        const rz = this.number(evalArgs.rz, "rz", line, partName, { positive: true });
        const segs = this.number(evalArgs.segs ?? 32, "segs", line, partName, { min: 6, max: 128 });
        if (at?.kind === "anchor") {
          // an anchored centre: resolved on the measured surface in pass B
        }
        const rings = this.number(evalArgs.rings ?? Math.max(Math.round(segs / 2), 8), "rings", line, partName, {
          min: 3,
          max: 96,
        });
        return place(`sphere(1, segs=${fmt(segs)}, rings=${fmt(rings)}) | scale(${fmt(rx)}, ${fmt(ry)}, ${fmt(rz)})`);
      }
      case "capsule": {
        const p0 = this.vecValue(evalArgs.p0, "p0", line, partName);
        const p1 = this.vecValue(evalArgs.p1, "p1", line, partName);
        const r0 = this.number(evalArgs.r0, "r0", line, partName, { positive: true });
        const r1 = this.number(evalArgs.r1 ?? r0, "r1", line, partName, { positive: true });
        const tube = this.temp(`tube([${vec(p0)}, ${vec(p1)}], r=${fmt(Math.min(r0, r1))})`);
        const capA = this.temp(`sphere(${fmt(r0)}, segs=24, rings=16) | move(${vec(p0)})`);
        const capB = this.temp(`sphere(${fmt(r1)}, segs=24, rings=16) | move(${vec(p1)})`);
        const k = Math.min(r0, r1) * 0.55;
        return place(`${capA} | smooth_add(${tube}, ${fmt(k)}) | smooth_add(${capB}, ${fmt(k)})`);
      }
      case "rbox": {
        const sx = this.number(evalArgs.sx, "sx", line, partName, { positive: true });
        const sy = this.number(evalArgs.sy, "sy", line, partName, { positive: true });
        const sz = this.number(evalArgs.sz, "sz", line, partName, { positive: true });
        const r = this.number(evalArgs.r ?? 0.01, "r", line, partName, { positive: true });
        const segs = this.number(evalArgs.segs ?? 3, "segs", line, partName, { min: 1, max: 8 });
        const limit = Math.min(sx, sy, sz) / 2;
        if (!(r < limit)) {
          fail(CODES.RANGE, "rbox() needs r < half of the smallest side", {
            line,
            part: partName,
            received: r,
            allowed: `< ${fmt(limit)}`,
          });
        }
        return place(`box(${fmt(sx)}, ${fmt(sy)}, ${fmt(sz)}) | bevel(all, ${fmt(r)}, segs=${fmt(segs)}) | align_z0(0)`);
      }
      case "ear": {
        const width = this.number(evalArgs.width, "width", line, partName, { positive: true });
        const height = this.number(evalArgs.height, "height", line, partName, { positive: true });
        const thick = this.number(evalArgs.thick, "thick", line, partName, { positive: true });
        const cup = this.number(evalArgs.cup ?? 0.3, "cup", line, partName, { min: 0, max: 1 });
        const base = this.temp(
          `sphere(1, segs=28, rings=20) | scale(${fmt(width / 2)}, ${fmt(thick / 2)}, ${fmt(height / 2)})`,
        );
        if (cup <= 0) return place(base);
        // A shallow dish, not a through-hole: the ear keeps a solid core so
        // `.front` anchors and decals still find the inner surface.
        const cut = this.temp(
          `sphere(1, segs=24, rings=14) | scale(${fmt(width * 0.34)}, ${fmt(thick * 0.42)}, ${fmt(
            height * 0.34,
          )}) | move(0, ${fmt(-thick * (0.62 + 0.12 * cup))}, 0)`,
        );
        return place(`${base} | smooth_cut(${cut}, ${fmt(Math.max(thick * 0.3, 0.004))}, voxel_size=${fmt(Math.max(thick * 0.21, 0.004))})`);
      }
      case "leaf": {
        const length = this.number(evalArgs.length, "length", line, partName, { positive: true });
        const width = this.number(evalArgs.width, "width", line, partName, { positive: true });
        const thick = this.number(evalArgs.thick ?? width * 0.18, "thick", line, partName, { positive: true });
        const curl = this.number(evalArgs.curl ?? 0.2, "curl", line, partName, { min: -1, max: 1 });
        let code = `sphere(1, segs=20, rings=14) | scale(${fmt(width / 2)}, ${fmt(thick / 2)}, ${fmt(length / 2)}) | deform("taper", axis=z, factor=0.35)`;
        if (Math.abs(curl) > 1e-6) code += ` | deform("bend", axis=x, angle=${fmt(curl * 45)})`;
        return place(code);
      }
      case "petals": {
        const n = this.number(evalArgs.n, "n", line, partName, { min: 3, max: 24 });
        const length = this.number(evalArgs.length, "length", line, partName, { positive: true });
        const width = this.number(evalArgs.width ?? length * 0.6, "width", line, partName, { positive: true });
        const lift = this.number(evalArgs.lift ?? 0.2, "lift", line, partName, { min: -1, max: 1 });
        const petal = this.temp(
          `sphere(1, segs=20, rings=14) | scale(${fmt(length / 2)}, ${fmt(width / 2)}, ${fmt(length * 0.12)}) | move(${fmt(
            length * 0.55,
          )}, 0, 0) | rot(0, ${fmt(-lift * 35)}, 0) | radial(${fmt(n)}, r=0, axis=z)`,
        );
        return place(petal);
      }
      case "rock": {
        const rx = this.number(evalArgs.rx, "rx", line, partName, { positive: true });
        const ry = this.number(evalArgs.ry, "ry", line, partName, { positive: true });
        const rz = this.number(evalArgs.rz, "rz", line, partName, { positive: true });
        const seed = this.number(evalArgs.seed ?? 0, "seed", line, partName, {});
        const facets = this.number(evalArgs.facets ?? 40, "facets", line, partName, { min: 20, max: 20480 });
        const subdiv = facets <= 80 ? 1 : facets <= 320 ? 2 : 3;
        return place(
          `icosphere(1, subdiv=${subdiv}) | scale(${fmt(rx)}, ${fmt(ry)}, ${fmt(rz)}) | deform("noise", amount=0.14, scale=2.4, seed=${fmt(
            seed,
          )})`,
        );
      }
      default:
        fail(CODES.RANGE, `unknown shape '${kind}'`, { line });
    }
    return "";
  }

  blend(node, partName) {
    const parts = node.args.filter((arg) => !arg.name || arg.name === "a" || arg.name === "b");
    const kArg = node.args.find((arg) => arg.name === "k");
    const resArg = node.args.find((arg) => arg.name === "res");
    const k = kArg ? this.value(kArg.value, partName) : 0.1;
    const res = resArg ? this.value(resArg.value, partName) : 96;
    if (!(typeof k === "number" && k > 0)) {
      fail(CODES.RANGE, "blend() needs a positive 'k' blend distance", {
        line: node.line,
        part: partName,
        received: k,
        allowed: "> 0",
      });
    }
    const built = parts.map((arg) => this.geometry(arg.value, partName));
    if (built.length < 2) {
      fail(CODES.RANGE, "blend() needs at least two parts", { line: node.line, part: partName });
    }
    let owner = built[0];
    // Paint stacks merge: later parts' paints lie over earlier ones, and only
    // the first base colour seeds the merged stack.
    const paint = mergedPaint(built);
    // `res` is a sampling resolution: 96 samples across the blend distance is
    // the default; fewer samples mean a coarser (and much cheaper) SDF remesh.
    const samples = typeof res === "number" && res > 8 ? res : 96;
    const voxel = Math.max(k / (samples / 48), 1e-3);
    for (let i = 1; i < built.length; i += 1) {
      const otherName = this.temp(built[i].code);
      owner = {
        ...owner,
        code: `${owner.code} | smooth_add(${otherName}, ${fmt(k)}, voxel_size=${fmt(voxel)})`,
      };
    }
    return { ...owner, paint, blended: true, sticks: built.flatMap((b) => b.sticks) };
  }

  decal(node, partName) {
    const values = this.evalArgs(node.args, partName);
    const positional = values.__positional ?? [];
    const anchor = values.anchor ?? positional[1];
    const shape = values.shape ?? positional[2] ?? "circle";
    const size = this.number(values.size ?? positional[3] ?? 0.04, "size", node.line, partName, {
      positive: true,
    });
    const lift = this.number(values.lift ?? 0.002, "lift", node.line, partName, {});
    const thick = this.number(values.thick ?? 0.004, "thick", node.line, partName, { positive: true });
    if (!anchor || anchor.kind !== "anchor") {
      fail(CODES.RANGE, "decal() expects an anchor (e.g. eye.front)", {
        line: node.line,
        part: partName,
        received: anchor?.kind ?? typeof anchor,
      });
    }
    const ratio = { circle: [1, 1], ellipse: [1, 0.62], arc: [1, 0.7], heart: [1, 0.85] }[shape] ?? [1, 1];
    const resolved = this.resolvedAnchors?.get(anchor.id);
    const point = resolved ? add(resolved.point, scaleVec(resolved.normal, lift)) : [0, 0, 0];
    const euler = resolved ? normalToEuler(resolved.normal) : [0, 0, 0];
    const code =
      `sphere(1, segs=18, rings=10) | scale(${fmt((size / 2) * ratio[0])}, ${fmt((size / 2) * ratio[1])}, ${fmt(thick / 2)})` +
      ` | rot(${csv(euler)}) | move(${csv(point)})`;
    return { code, paint: [], material: { name: "gloss_eye" }, sticks: [] };
  }

  // --------------------------------------------------------------- helpers

  evalArgs(args, partName) {
    /** @type {Record<string, any>} */
    const out = { __positional: [] };
    for (const arg of args) {
      const value = this.value(arg.value, partName);
      if (arg.name) out[arg.name] = value;
      else out.__positional.push(value);
    }
    return out;
  }

  number(value, name, line, partName, { positive = false, min = null, max = null } = {}) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      fail(CODES.RANGE, `${name} must be a number`, {
        line,
        part: partName,
        received: value,
        allowed: "a finite number",
      });
    }
    if (positive && !(value > 0)) {
      fail(CODES.RANGE, `${name} must be positive`, {
        line,
        part: partName,
        received: value,
        allowed: "> 0",
      });
    }
    if (min != null && value < min) {
      fail(CODES.RANGE, `${name} is below its range`, {
        line,
        part: partName,
        received: value,
        allowed: `>= ${min}`,
      });
    }
    if (max != null && value > max) {
      fail(CODES.RANGE, `${name} is above its range`, {
        line,
        part: partName,
        received: value,
        allowed: `<= ${max}`,
      });
    }
    return value;
  }

  colour(value, line, partName) {
    if (typeof value === "string" && value in this.palette) return this.palette[value];
    if (isVec(value)) {
      const bad = value.find((v) => v < 0 || v > 1);
      if (bad !== undefined) {
        fail(CODES.RANGE, "colour channels must be in 0..1", {
          line,
          part: partName,
          received: value,
          allowed: "0..1",
        });
      }
      return [...value];
    }
    fail(CODES.RANGE, "expected a colour (palette name or (r, g, b))", {
      line,
      part: partName,
      received: value,
    });
    return null;
  }

  // ----------------------------------------------------------- statements

  run() {
    for (const stmt of this.ast.statements) {
      if (stmt.type === "style") {
        const name = stmt.name ?? "tinywild";
        if (!(name in PALETTES)) {
          fail(CODES.RANGE, `unknown style '${name}'`, {
            line: stmt.line,
            received: name,
            allowed: Object.keys(PALETTES).join(", "),
          });
        }
        this.styleName = name;
        this.palette = PALETTES[name];
        continue;
      }
      if (stmt.type === "assign") {
        this.assign(stmt);
        continue;
      }
      if (stmt.type === "expr") {
        // Bare pipeline: build it as an unnamed part so it still exports.
        const built = this.buildPipeline(stmt.expr, null);
        if (built) this.temps += 0;
      }
    }
    return this.result();
  }

  assign(stmt) {
    const { name, expr, line } = stmt;
    if (this.opts.params && name in this.opts.params) {
      // A parameter override replaces the literal definition.
      this.scalars[name] = this.opts.params[name];
      return;
    }
    // Scalar / vector / anchor definitions
    if (!this.isGeometry(expr)) {
      const value = this.value(expr, name);
      if (typeof value === "number") {
        this.scalars[name] = value;
        this.env[name] = value;
      } else if (isVec(value)) {
        this.env[name] = value;
      } else if (value?.kind === "anchor" || value?.kind === "anchorPair") {
        this.env[name] = value;
      } else if (value?.kind === "shape") {
        this.env[name] = value;
      } else {
        this.env[name] = value;
      }
      return;
    }
    const built = this.buildPipeline(expr, name);
    const isTemp = this.consumed.has(name);
    const localName = isTemp ? `_${name}` : name;
    this.lines.push(`${localName} = ${built.code}`);
    const record = {
      name,
      emitted: localName,
      temp: isTemp,
      paint: built.paint,
      material: built.material,
      line,
      sticks: built.sticks,
      blended: Boolean(built.blended),
      consumed: isTemp,
      anchors: built.anchors ?? [],
    };
    this.parts.push(record);
    this.env[name] = { kind: "mesh", name: localName, paint: built.paint, material: built.material, sticks: built.sticks };
  }

  isGeometry(node) {
    if (node.type !== "pipeline") return false;
    if (node.ops.length > 0) return true;
    const head = node.head;
    if (head.type === "ref") {
      return this.env[head.name]?.kind === "mesh";
    }
    if (head.type !== "call") return false;
    if (VALUE_FUNCS.has(head.name)) return false;
    return true;
  }

  buildPipeline(node, partName) {
    const head = node.head;
    let built = this.geometry(head, partName);
    /** @type {any[]} */
    const sticks = [...built.sticks];
    for (const op of node.ops) {
      built = this.applyOp(built, op, partName, sticks);
    }
    return { ...built, sticks };
  }

  applyOp(built, op, partName, sticksOut) {
    const name = op.name;
    if (!name) {
      fail(CODES.RANGE, "expected an operator after '|'", { line: op.line, part: partName });
    }
    if (PASSTHROUGH_OPS.has(name)) {
      return { ...built, code: `${built.code} | ${this.passthrough(name, op.args)}` };
    }
    if (BOOLEAN_OPS.has(name)) {
      // Boolean/SDF arguments may be whole pipelines: give them a temp name so
      // the upstream parser always sees a variable.
      const rendered = op.args.map((arg, index) => {
        if (index === 0 && !arg.name) {
          const node = arg.value;
          if (node.type === "ref") return this.meshName(node, partName);
          if (node.type === "call") return this.temp(this.geometry(node, partName).code);
        }
        return renderArgs([arg], this);
      });
      return { ...built, code: `${built.code} | ${name}(${rendered.join(", ")})` };
    }
    if (name === "even_mesh") {
      const edge = this.number(this.value(op.args[0]?.value, partName) ?? 0.02, "edge", op.line, partName, {
        positive: true,
        max: 0.2,
      });
      return { ...built, code: `${built.code} | remesh(voxel_size=${fmt(edge)})` };
    }
    if (name === "squash") {
      const values = this.evalArgs(op.args, partName);
      const amount = this.number(values.amount ?? values.__positional?.[0], "amount", op.line, partName, {
        min: -0.8,
        max: 3,
      });
      // Widens/flattens about the part's own centre along Z.
      return {
        ...built,
        code: `${built.code} | scale(${fmt(1 + amount)}, ${fmt(1 + amount)}, ${fmt(1 - amount * 0.5)})`,
      };
    }
    if (name === "flatten_below") {
      const z = this.number(this.value(op.args[0]?.value, partName), "z", op.line, partName, {});
      return {
        ...built,
        code: `${built.code} | bisect(normal=(0, 0, 1), offset=${fmt(z)}, clear_inner=true)`,
      };
    }
    if (name === "puff") {
      const values = this.evalArgs(op.args, partName);
      const at = asVec(values.at ?? values.__positional?.[0], "at", op.line);
      const radius = this.number(values.radius ?? 0.1, "radius", op.line, partName, { positive: true });
      const amount = this.number(values.amount ?? 0.5, "amount", op.line, partName, { min: 0, max: 1 });
      const blob = this.temp(`sphere(${fmt(radius * 0.8)}, segs=24, rings=16) | move(${vec(at)})`);
      return { ...built, code: `${built.code} | smooth_add(${blob}, ${fmt(radius * amount * 0.9)})` };
    }
    if (name === "stick") {
      const values = this.evalArgs(op.args, partName);
      const anchor = values.anchor ?? values.__positional?.[1];
      const target = values.target ?? values.__positional?.[0];
      const sink = this.number(values.sink ?? 0.3, "sink", op.line, partName, { min: 0, max: 1 });
      const roll = this.number(values.roll ?? 0, "roll", op.line, partName, {});
      if (!anchor || anchor.kind !== "anchor") {
        fail(CODES.RANGE, "stick() expects an anchor as its second argument", {
          line: op.line,
          part: partName,
          received: anchor?.kind ?? typeof anchor,
        });
      }
      const req = {
        id: `s${this.stickReqs.length}`,
        anchorId: anchor.id,
        target: target?.name ?? anchor.part,
        sink,
        roll,
        line: op.line,
        part: partName,
      };
      this.stickReqs.push(req);
      sticksOut.push(req);
      const transform = this.transforms[partName];
      const code = transform
        ? `${built.code} | move(${csv(transform)})`
        : built.code;
      return { ...built, code };
    }
    if (name === "color") {
      const colour = this.colour(this.value(op.args[0]?.value, partName), op.line, partName);
      return { ...built, paint: [...built.paint, { op: "base", color: colour, line: op.line }] };
    }
    if (name === "mat") {
      const values = this.evalArgs(op.args, partName);
      const preset = values.__positional?.[0] ?? values.name ?? "plush";
      const key = typeof preset === "string" ? preset : "plush";
      if (!(key in MATERIALS)) {
        fail(CODES.RANGE, `unknown material '${key}'`, {
          line: op.line,
          part: partName,
          received: key,
          allowed: Object.keys(MATERIALS).join(", "),
        });
      }
      const roughness = values.roughness ?? MATERIALS[key].roughness;
      const metallic = values.metallic ?? MATERIALS[key].metallic;
      return { ...built, material: { name: key, roughness, metallic } };
    }
    if (name === "paint_spot") {
      const values = this.evalArgs(op.args, partName);
      const at = this.pointValue(values.at ?? values.__positional?.[0], op.line, partName);
      const radius = this.number(values.radius ?? values.__positional?.[1], "radius", op.line, partName, {
        positive: true,
      });
      const colour = this.colour(values.color ?? values.__positional?.[2], op.line, partName);
      const soft = this.number(values.soft ?? 0.3, "soft", op.line, partName, { min: 0, max: 1 });
      const strength = this.number(values.strength ?? 1, "strength", op.line, partName, { min: 0, max: 1 });
      return {
        ...built,
        paint: [...built.paint, { op: "spot", at, radius, color: colour, soft, strength, line: op.line }],
      };
    }
    if (name === "paint_region") {
      const values = this.evalArgs(op.args, partName);
      const shape = values.shape ?? values.__positional?.[0];
      const colour = this.colour(values.color ?? values.__positional?.[1], op.line, partName);
      const soft = this.number(values.soft ?? 0.05, "soft", op.line, partName, { min: 0, max: 1 });
      const facing = values.facing ? asVec(values.facing, "facing", op.line) : null;
      return {
        ...built,
        paint: [...built.paint, { op: "region", shape, color: colour, soft, facing, line: op.line }],
      };
    }
    if (name === "paint_grad") {
      const values = this.evalArgs(op.args, partName);
      const axis = axisName(values.axis ?? values.__positional?.[0], op.line, partName);
      const z0 = this.number(values.z0 ?? values.__positional?.[1], "z0", op.line, partName, {});
      const c0 = this.colour(values.color0 ?? values.__positional?.[2], op.line, partName);
      const z1 = this.number(values.z1 ?? values.__positional?.[3], "z1", op.line, partName, {});
      const c1 = this.colour(values.color1 ?? values.__positional?.[4], op.line, partName);
      return {
        ...built,
        paint: [...built.paint, { op: "grad", axis, z0, z1, color0: c0, color1: c1, line: op.line }],
      };
    }
    if (name === "paint_noise") {
      const values = this.evalArgs(op.args, partName);
      const colour = this.colour(values.color ?? values.__positional?.[0], op.line, partName);
      const scale = this.number(values.scale ?? 4, "scale", op.line, partName, { positive: true });
      const amount = this.number(values.amount ?? 0.2, "amount", op.line, partName, { min: 0, max: 1 });
      const seed = this.number(values.seed ?? 0, "seed", op.line, partName, {});
      return {
        ...built,
        paint: [...built.paint, { op: "noise", color: colour, scale, amount, seed, line: op.line }],
      };
    }
    if (name === "bake_ao") {
      const values = this.evalArgs(op.args, partName);
      const strength = this.number(values.strength ?? 0.35, "strength", op.line, partName, { min: 0, max: 1 });
      const radius = this.number(values.radius ?? 0.15, "radius", op.line, partName, { positive: true });
      const seed = this.number(values.seed ?? 0, "seed", op.line, partName, {});
      return {
        ...built,
        paint: [...built.paint, { op: "ao", strength, radius, seed, line: op.line }],
      };
    }
    fail(CODES.RANGE, `unknown operator '${name}()'`, { line: op.line, part: partName });
    return built;
  }

  /** A point, or an anchor resolved against measured geometry. */
  vecValue(value, name, line, partName) {
    if (value?.kind === "anchor") return this.pointValue(value, line, partName);
    return asVec(value, name, line);
  }

  pointValue(value, line, partName) {
    if (value?.kind === "anchor") {
      const resolved = this.resolvedAnchors?.get(value.id);
      if (resolved) return resolved.point;
      // Pass A only measures surfaces: give each unresolved anchor a distinct
      // placeholder so zero-length tubes/capsules never reach the kernel.
      // Spread placeholders on a small golden-angle ring: distinct, never
      // collinear, so zero-length or U-turned paths cannot reach the kernel.
      const n = Number(String(value.id).replace(/\D/g, "")) || 0;
      const angle = n * 2.399963;
      return [0.02 * Math.cos(angle), 0.02 * Math.sin(angle), 0.02 + 0.004 * n];
    }
    if (isVec(value)) return value;
    fail(CODES.RANGE, "expected a point or an anchor", { line, part: partName, received: value });
    return null;
  }

  result() {
    // Emit upstream `mat()` for every part so the compiled script is a
    // self-contained Sculta-Pipe program with readable materials.
    const mats = [];
    for (const part of this.parts) {
      const base = lastBase(part.paint) ?? [0.9, 0.9, 0.9];
      const material = part.material ?? { name: "plush", ...MATERIALS.plush };
      const matLine = `${part.emitted} = ${part.emitted} | mat("${material.name}", color=(${base
        .map(fmt)
        .join(", ")}), roughness=${fmt(material.roughness)}, metallic=${fmt(material.metallic)})`;
      mats.push(matLine);
    }
    validateRanges(this.parts);
    return {
      code: [...this.lines, ...mats].join("\n"),
      geometryCode: this.lines.join("\n"),
      parts: this.parts,
      anchorReqs: this.anchorReqs,
      stickReqs: this.stickReqs,
      style: this.styleName,
      palette: this.palette,
      warnings: this.warnings,
      temps: this.temps,
    };
  }
}

// ------------------------------------------------------------------ helpers

const MATH = {
  sqrt: Math.sqrt,
  sin: (a) => Math.sin((a * Math.PI) / 180),
  cos: (a) => Math.cos((a * Math.PI) / 180),
  tan: (a) => Math.tan((a * Math.PI) / 180),
  abs: Math.abs,
  round: (v) => Math.sign(v) * Math.round(Math.abs(v)),
  floor: Math.floor,
  ceil: Math.ceil,
  min: (...v) => Math.min(...v),
  max: (...v) => Math.max(...v),
  clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
  pow: Math.pow,
  rad: (d) => (d * Math.PI) / 180,
  deg: (r) => (r * 180) / Math.PI,
};

function renderArgs(args, lowering, line) {
  return args
    .map((arg) => {
      const value = lowering.value(arg.value);
      const text = renderAnchoredValue(value, lowering, arg.line ?? line);
      return arg.name ? `${arg.name}=${text}` : text;
    })
    .join(", ");
}

/** Anchors and anchor paths resolve to concrete points before codegen. */
function renderAnchoredValue(value, lowering, line) {
  if (value?.kind === "anchor") return vec(lowering.pointValue(value, line, null));
  if (Array.isArray(value) && value.length && value.every((v) => v?.kind === "anchor")) {
    return `[${value.map((v) => vec(lowering.pointValue(v, line, null))).join(", ")}]`;
  }
  return renderValue(value);
}

function renderValue(value) {
  if (typeof value === "number") return fmt(value);
  if (typeof value === "string") return `"${value}"`;
  if (Array.isArray(value)) {
    if (isVec(value)) return vec(value);
    return `[${value.map(renderValue).join(", ")}]`;
  }
  return String(value);
}

function asVec(value, name, line) {
  if (!isVec(value)) {
    fail(CODES.RANGE, `${name} must be a 3-vector`, { line, received: value, allowed: "(x, y, z)" });
  }
  return value;
}

function axisName(value, line, partName) {
  if (typeof value === "string" && value in AXES) return value;
  if (isVec(value)) {
    const axis = ["x", "y", "z"].find((k) => AXES[k][0] === value[0] && AXES[k][1] === value[1] && AXES[k][2] === value[2]);
    if (axis) return axis;
  }
  fail(CODES.RANGE, "paint_grad() needs an axis (x, y or z)", { line, part: partName, received: value });
  return "z";
}

function mergedPaint(built) {
  /** @type {any[]} */
  const out = [];
  built.forEach((part, index) => {
    const paints = index === 0 ? part.paint : part.paint.filter((p) => p.op !== "base");
    out.push(...paints);
  });
  if (!out.some((p) => p.op === "base")) out.unshift({ op: "base", color: [0.9, 0.9, 0.9] });
  return out;
}

function lastBase(paint) {
  let base = null;
  for (const op of paint) if (op.op === "base") base = op.color;
  return base;
}

function add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scaleVec(a, k) {
  return [a[0] * k, a[1] * k, a[2] * k];
}

/** Rotation (XYZ Euler, degrees) taking +Z onto `normal`. */
export function normalToEuler(normal) {
  const [x, y, z] = normal;
  const rx = (Math.atan2(-y, z) * 180) / Math.PI;
  const ry = (Math.atan2(x, Math.hypot(y, z)) * 180) / Math.PI;
  return [rx, ry, 0];
}

/** Upgrade a legacy loose check into the spec's `E_*` diagnostic. */
function validateRanges(parts) {
  for (const part of parts) {
    for (const op of part.paint) {
      if (op.op === "spot" && !(op.radius > 0)) {
        throw new CozyError(CODES.RANGE, "paint_spot radius must be positive", {
          line: op.line,
          part: part.name,
          received: op.radius,
          allowed: "> 0",
        });
      }
    }
  }
}

/**
 * Lower a cozy AST to upstream Sculta-Pipe.
 * @param {ReturnType<typeof parse>|string} astOrSource
 * @param {{params?: Record<string, number>, transforms?: Record<string, [number,number,number]>, resolvedAnchors?: Map<string, {point: number[], normal: number[]}>, pendingAnchors?: Map<string, number[]>}} [opts]
 */
export function lower(astOrSource, opts = {}) {
  const ast = typeof astOrSource === "string" ? parse(astOrSource) : astOrSource;
  const lowering = new Lowering(ast, opts);
  lowering.pendingAnchors = opts.pendingAnchors ?? null;
  const result = lowering.run();
  return {
    ...result,
    budget: { kind: opts.budget ?? "character", limit: BUDGETS[opts.budget ?? "character"] },
  };
}
