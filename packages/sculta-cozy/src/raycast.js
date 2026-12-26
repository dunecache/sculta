/**
 * Surface anchors: ray casting against a built part.
 *
 * `anchor()`/`pair()` in the cozy language are resolved here, against real
 * exported geometry, so an agent (or the workshop sliders) never has to guess
 * where a detail belongs in depth.
 */

import { fail, CODES } from "./errors.js";

/** @typedef {{positions: number[], indices: number[], name: string}} Part */

function bbox(part) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const p = part.positions;
  for (let i = 0; i < p.length; i += 3) {
    for (let a = 0; a < 3; a += 1) {
      if (p[i + a] < min[a]) min[a] = p[i + a];
      if (p[i + a] > max[a]) max[a] = p[i + a];
    }
  }
  if (!Number.isFinite(min[0])) {
    min.fill(0);
    max.fill(0);
  }
  return {
    min,
    max,
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
  };
}

/**
 * Möller–Trumbore, nearest hit, double-sided.
 * @param {Part} part
 * @param {number[]} origin
 * @param {number[]} dir unit direction
 */
export function raycastPart(part, origin, dir) {
  const { positions, indices } = part;
  let best = Infinity;
  let bestPoint = null;
  let bestNormal = null;
  const eps = 1e-9;
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t] * 3;
    const ib = indices[t + 1] * 3;
    const ic = indices[t + 2] * 3;
    const ax = positions[ia];
    const ay = positions[ia + 1];
    const az = positions[ia + 2];
    const e1x = positions[ib] - ax;
    const e1y = positions[ib + 1] - ay;
    const e1z = positions[ib + 2] - az;
    const e2x = positions[ic] - ax;
    const e2y = positions[ic + 1] - ay;
    const e2z = positions[ic + 2] - az;
    const px = dir[1] * e2z - dir[2] * e2y;
    const py = dir[2] * e2x - dir[0] * e2z;
    const pz = dir[0] * e2y - dir[1] * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < eps) continue;
    const inv = 1 / det;
    const tx = origin[0] - ax;
    const ty = origin[1] - ay;
    const tz = origin[2] - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dir[0] * qx + dir[1] * qy + dir[2] * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const dist = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (dist <= 1e-6 || dist >= best) continue;
    best = dist;
    bestPoint = [origin[0] + dir[0] * dist, origin[1] + dir[1] * dist, origin[2] + dir[2] * dist];
    // Interpolate the shading normals: they are outward by construction, so no
    // orientation guessing is needed whether the ray starts inside or outside.
    const w0 = 1 - u - v;
    const normals = part.normals;
    let nx = normals[ia] * w0 + normals[ib] * u + normals[ic] * v;
    let ny = normals[ia + 1] * w0 + normals[ib + 1] * u + normals[ic + 1] * v;
    let nz = normals[ia + 2] * w0 + normals[ib + 2] * u + normals[ic + 2] * v;
    let len = Math.hypot(nx, ny, nz);
    if (len < 1e-6) {
      // fall back to the geometric normal, oriented against the ray
      nx = e1y * e2z - e1z * e2y;
      ny = e1z * e2x - e1x * e2z;
      nz = e1x * e2y - e1y * e2x;
      len = Math.hypot(nx, ny, nz) || 1;
      if ((nx * dir[0] + ny * dir[1] + nz * dir[2]) / len > 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
    }
    bestNormal = [nx / len, ny / len, nz / len];
  }
  return bestPoint ? { point: bestPoint, normal: bestNormal, distance: best } : null;
}

/** Projected extent of a part along a unit axis. */
export function extentAlong(part, axis) {
  let lo = Infinity;
  let hi = -Infinity;
  const p = part.positions;
  for (let i = 0; i < p.length; i += 3) {
    const d = p[i] * axis[0] + p[i + 1] * axis[1] + p[i + 2] * axis[2];
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  return { lo, hi, depth: hi - lo };
}

/**
 * Resolve every anchor request and stick in order.
 *
 * @param {ReturnType<import("./lower.js").lower>} lowered
 * @param {Part[]} parts
 * @returns {{anchors: Map<string, {point: number[], normal: number[], name: string}>, transforms: Record<string, number[]>}}
 */
export function resolveAnchors(lowered, parts) {
  const byName = new Map(parts.map((part) => [part.name, part]));
  const transforms = {};
  /** @type {Map<string, {point: number[], normal: number[], name: string}>} */
  const anchors = new Map();

  const lookup = (cozyName) => {
    const record = lowered.parts.find((p) => p.name === cozyName);
    const emitted = record?.emitted ?? cozyName;
    return byName.get(emitted) ?? byName.get(cozyName) ?? null;
  };

  const originFor = (req, part) => {
    const shift = transforms[req.part] ?? [0, 0, 0];
    const box = bbox(part);
    if (req.from && typeof req.from === "object" && req.from.kind === "pair") {
      // Start outside the *front* face and cast inward (+Y), so the first hit is
      // the front surface the agent actually wants.
      const margin = Math.max(box.size[1] * 0.5, 0.05);
      return [
        req.from.x + shift[0],
        box.min[1] - margin + shift[1],
        req.from.height + shift[2],
      ];
    }
    if (Array.isArray(req.from)) {
      return [req.from[0] + shift[0], req.from[1] + shift[1], req.from[2] + shift[2]];
    }
    return [box.center[0] + shift[0], box.center[1] + shift[1], box.center[2] + shift[2]];
  };

  const resolveOne = (req) => {
    if (anchors.has(req.id)) return anchors.get(req.id);
    const part = lookup(req.part);
    if (!part) {
      // An anchor on a merged/consumed part cannot be resolved: the geometry
      // is no longer an independent surface.
      fail(CODES.ANCHOR_MISS, `anchor '${req.name}' targets '${req.part}', which is not a surface part`, {
        line: req.line,
        part: req.part,
      });
    }
    const shift = transforms[req.part] ?? [0, 0, 0];
    const origin = originFor(req, part);
    // Cast in the part's own (unshifted) frame, then report in final space.
    const local = [origin[0] - shift[0], origin[1] - shift[1], origin[2] - shift[2]];
    const hit = raycastPart(part, local, req.dir);
    if (!hit) {
      fail(CODES.ANCHOR_MISS, `anchor ray for '${req.name}' hit nothing`, {
        line: req.line,
        part: req.part,
        received: `origin ${origin.map((v) => v.toFixed(3)).join(", ")} dir ${req.dir.join(", ")}`,
        allowed: "a ray that hits the part",
      });
    }
    const offset = req.shift ?? [0, 0, 0];
    const lift = req.lift ?? 0;
    const value = {
      point: [
        hit.point[0] + shift[0] + offset[0] + hit.normal[0] * lift,
        hit.point[1] + shift[1] + offset[1] + hit.normal[1] * lift,
        hit.point[2] + shift[2] + offset[2] + hit.normal[2] * lift,
      ],
      normal: hit.normal,
      lifted: [hit.normal[0] * lift, hit.normal[1] * lift, hit.normal[2] * lift],
      name: req.name,
      part: req.part,
    };
    anchors.set(req.id, value);
    return value;
  };

  // Sticks are applied in statement order; each one only depends on anchors
  // that are already resolvable, so a single ordered pass converges.
  for (const stick of lowered.stickReqs) {
    const anchor = resolveOne(lowered.anchorReqs.find((a) => a.id === stick.anchorId));
    const attached = lookup(stick.part);
    if (!attached) {
      fail(CODES.ANCHOR_MISS, `stick() target '${stick.part}' has no geometry`, {
        line: stick.line,
        part: stick.part,
      });
    }
    const axis = anchor.normal;
    const { lo, depth } = extentAlong(attached, axis);
    const box = bbox(attached);
    const lateral = [
      box.center[0] - (box.center[0] * axis[0] + box.center[1] * axis[1] + box.center[2] * axis[2]) * axis[0],
      box.center[1] - (box.center[0] * axis[0] + box.center[1] * axis[1] + box.center[2] * axis[2]) * axis[1],
      box.center[2] - (box.center[0] * axis[0] + box.center[1] * axis[1] + box.center[2] * axis[2]) * axis[2],
    ];
    const anchorU = anchor.point[0] * axis[0] + anchor.point[1] * axis[1] + anchor.point[2] * axis[2];
    const targetLateral = [
      anchor.point[0] - anchorU * axis[0],
      anchor.point[1] - anchorU * axis[1],
      anchor.point[2] - anchorU * axis[2],
    ];
    const along = anchorU - stick.sink * depth - lo;
    transforms[stick.part] = [
      targetLateral[0] - lateral[0] + along * axis[0],
      targetLateral[1] - lateral[1] + along * axis[1],
      targetLateral[2] - lateral[2] + along * axis[2],
    ];
  }

  for (const req of lowered.anchorReqs) resolveOne(req);

  return { anchors, transforms };
}

export { bbox };
