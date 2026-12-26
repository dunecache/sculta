/**
 * Paint: evaluate a part's ordered paint stack into per-corner colours.
 *
 * Everything here is deterministic (value noise with an explicit seed, no
 * Math.random) and expressed in display sRGB -> linear RGB, matching the fork
 * spec: "Colors are written as display sRGB from 0 to 1, stored as linear RGB,
 * and exported as linear COLOR_0".
 */

import { toLinear } from "./style.js";

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function smoothstep(edge0, edge1, x) {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerp(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

/** SplitMix64-style integer hash -> [0,1). */
function hash3(x, y, z, seed) {
  let h = 0x9e3779b9 ^ Math.imul(seed | 0, 0x85ebca6b);
  h = Math.imul(h ^ (x | 0), 0xcc9e2d51);
  h = Math.imul(h ^ (y | 0), 0x1b873593);
  h = Math.imul(h ^ (z | 0), 0xe6546b64);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2545f491);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function valueNoise(x, y, z, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const xf = x - xi;
  const yf = y - yi;
  const zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const w = zf * zf * (3 - 2 * zf);
  const c = (dx, dy, dz) => hash3(xi + dx, yi + dy, zi + dz, seed);
  const x00 = c(0, 0, 0) + (c(1, 0, 0) - c(0, 0, 0)) * u;
  const x10 = c(0, 1, 0) + (c(1, 1, 0) - c(0, 1, 0)) * u;
  const x01 = c(0, 0, 1) + (c(1, 0, 1) - c(0, 0, 1)) * u;
  const x11 = c(0, 1, 1) + (c(1, 1, 1) - c(0, 1, 1)) * u;
  const y0 = x00 + (x10 - x00) * v;
  const y1 = x01 + (x11 - x01) * v;
  return y0 + (y1 - y0) * w;
}

/** Approximate signed distance to a paint-region shape (negative inside). */
function shapeDistance(shape, point) {
  if (!shape) return Infinity;
  const p = point;
  if (shape.shape === "ellipsoid") {
    const [cx, cy, cz] = shape.center;
    const [rx, ry, rz] = shape.radii;
    const qx = (p[0] - cx) / rx;
    const qy = (p[1] - cy) / ry;
    const qz = (p[2] - cz) / rz;
    const f = Math.hypot(qx, qy, qz) - 1;
    return f * Math.min(rx, ry, rz);
  }
  if (shape.shape === "capsule") {
    const [ax, ay, az] = shape.p0;
    const [bx, by, bz] = shape.p1;
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const len2 = dx * dx + dy * dy + dz * dz || 1e-9;
    const t = clamp01(((p[0] - ax) * dx + (p[1] - ay) * dy + (p[2] - az) * dz) / len2);
    const qx = p[0] - (ax + dx * t);
    const qy = p[1] - (ay + dy * t);
    const qz = p[2] - (az + dz * t);
    return Math.hypot(qx, qy, qz) - shape.radius;
  }
  if (shape.shape === "rbox") {
    const [cx, cy, cz] = shape.center;
    const hx = shape.size[0] / 2;
    const hy = shape.size[1] / 2;
    const hz = shape.size[2] / 2;
    const qx = Math.abs(p[0] - cx) - hx;
    const qy = Math.abs(p[1] - cy) - hy;
    const qz = Math.abs(p[2] - cz) - hz;
    return (
      Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) +
      Math.min(Math.max(qx, Math.max(qy, qz)), 0) -
      shape.radius
    );
  }
  return Infinity;
}

/** Build the implicit form of a shape descriptor (in model space). */
export function shapeImplicit(shape) {
  if (!shape) return null;
  if (shape.shape === "ellipsoid") {
    return {
      shape: "ellipsoid",
      center: shape.center,
      radii: shape.radii,
    };
  }
  if (shape.shape === "capsule") {
    return { shape: "capsule", p0: shape.p0, p1: shape.p1, radius: shape.radius };
  }
  if (shape.shape === "rbox") {
    return { shape: "rbox", center: shape.center, size: shape.size, radius: shape.radius };
  }
  return null;
}

/**
 * Build 1-ring adjacency for the ambient-occlusion cavity term.
 * @param {number[]} indices
 * @param {number} count
 */
function adjacency(indices, count) {
  const neighbours = Array.from({ length: count }, () => new Set());
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    neighbours[a].add(b).add(c);
    neighbours[b].add(a).add(c);
    neighbours[c].add(a).add(b);
  }
  return neighbours.map((set) => [...set]);
}

/**
 * Evaluate a paint stack for one part.
 *
 * @param {{positions: number[], normals: number[], indices: number[], vertexCount: number}} part
 * @param {any[]} ops
 * @returns {Float32Array} linear RGB, 3 floats per vertex
 */
export function paintPart(part, ops) {
  const count = part.vertexCount;
  const out = new Float32Array(count * 3);
  const positions = part.positions;
  const normals = part.normals;

  let base = [0.9, 0.9, 0.9];
  let hasBase = false;
  for (const op of ops) {
    if (op.op === "base") {
      base = op.color;
      hasBase = true;
    }
  }
  if (!hasBase) base = [0.9, 0.9, 0.9];

  const aoOps = ops.filter((op) => op.op === "ao");
  const neighbours = aoOps.length ? adjacency(part.indices, count) : null;

  for (let i = 0; i < count; i += 1) {
    const p = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
    const n = [normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]];
    let color = [...base];
    let seeded = false;

    for (const op of ops) {
      switch (op.op) {
        case "base":
          color = [...op.color];
          seeded = true;
          break;
        case "spot": {
          const dx = p[0] - op.at[0];
          const dy = p[1] - op.at[1];
          const dz = p[2] - op.at[2];
          const d = Math.hypot(dx, dy, dz);
          const inner = op.radius * (1 - op.soft);
          const w = 1 - smoothstep(inner, op.radius, d);
          if (w > 0) color = lerp(color, op.color, w * op.strength);
          break;
        }
        case "region": {
          const dist = shapeDistance(op.shape, p);
          if (!Number.isFinite(dist)) break;
          let w = clamp01(-dist / Math.max(op.soft, 1e-6));
          if (op.facing) {
            const facing =
              (n[0] * op.facing[0] + n[1] * op.facing[1] + n[2] * op.facing[2]) /
              (Math.hypot(...n) || 1);
            w *= smoothstep(-0.25, 0.35, facing);
          }
          if (w > 0) color = lerp(color, op.color, w);
          break;
        }
        case "grad": {
          const axis = op.axis === "x" ? 0 : op.axis === "y" ? 1 : 2;
          const t = clamp01((p[axis] - op.z0) / (op.z1 - op.z0 || 1e-9));
          color = lerp(op.color0, op.color1, t);
          break;
        }
        case "noise": {
          const value = valueNoise(
            p[0] * op.scale,
            p[1] * op.scale,
            p[2] * op.scale,
            op.seed,
          );
          color = lerp(color, op.color, clamp01(value * op.amount * 2));
          break;
        }
        case "ao": {
          const nbrs = neighbours[i];
          if (!nbrs.length) break;
          let cavity = 0;
          for (const j of nbrs) {
            const dx = positions[j * 3] - p[0];
            const dy = positions[j * 3 + 1] - p[1];
            const dz = positions[j * 3 + 2] - p[2];
            const len = Math.hypot(dx, dy, dz) || 1e-9;
            const dot = (dx * n[0] + dy * n[1] + dz * n[2]) / len;
            if (dot < 0) cavity -= dot;
          }
          cavity = clamp01((cavity / nbrs.length) * 1.6);
          const shade = 1 - op.strength * cavity;
          color = [color[0] * shade, color[1] * shade, color[2] * shade];
          break;
        }
        default:
          break;
      }
    }
    void seeded;
    const linear = toLinear(color);
    out[i * 3] = linear[0];
    out[i * 3 + 1] = linear[1];
    out[i * 3 + 2] = linear[2];
  }
  return out;
}
