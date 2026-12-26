/**
 * `compare` — measure a build against the approved reference art.
 *
 *   node tools/compare.mjs reference/cappy-front.png build/cappy-front.png \
 *     [--overlay build/overlay.png] [--json build/compare.json] [--quiet]
 *
 * Both images are segmented into a silhouette, the render is scaled so its
 * character height matches the reference, and the tool reports:
 *
 *   - silhouette IoU (union/intersection of the two masks)
 *   - mean / p95 CIEDE2000 colour error over the shared silhouette
 *   - a landmark table (eyes, nose, inner ears, blush, scarf, head, feet) with
 *     every quantity expressed as a fraction of the character height, so the
 *     numbers are directly comparable between a 130 px drawing and a 900 px
 *     render
 *
 * The overlay writes the reference silhouette in green, the render in red and
 * the overlap in yellow — the fastest way to see which part of a model is off.
 */

import { readFile, writeFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { encodePng } from "./preview.mjs";

/* ------------------------------------------------------------------- png ---- */

/** Decode an 8-bit RGB/RGBA non-interlaced PNG into RGB bytes. */
export function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  const idat = [];
  let palette = null;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8) throw new Error(`only 8-bit PNGs are supported (got ${bitDepth})`);
  if (interlace !== 0) throw new Error("interlaced PNGs are not supported");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!channels) throw new Error(`unsupported colour type ${colourType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = new Uint8Array(width * height * 3);
  const prev = new Uint8Array(stride);
  const line = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const start = y * (stride + 1) + 1;
    for (let i = 0; i < stride; i += 1) line[i] = raw[start + i];
    switch (filter) {
      case 0:
        break;
      case 1:
        for (let i = channels; i < stride; i += 1) line[i] = (line[i] + line[i - channels]) & 0xff;
        break;
      case 2:
        for (let i = 0; i < stride; i += 1) line[i] = (line[i] + prev[i]) & 0xff;
        break;
      case 3:
        for (let i = 0; i < stride; i += 1) {
          const left = i >= channels ? line[i - channels] : 0;
          line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < stride; i += 1) {
          const a = i >= channels ? line[i - channels] : 0;
          const b = prev[i];
          const c = i >= channels ? prev[i - channels] : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          line[i] = (line[i] + pred) & 0xff;
        }
        break;
      default:
        throw new Error(`bad PNG filter ${filter}`);
    }
    for (let x = 0; x < width; x += 1) {
      const di = (y * width + x) * 3;
      if (colourType === 2 || colourType === 6) {
        out[di] = line[x * channels];
        out[di + 1] = line[x * channels + 1];
        out[di + 2] = line[x * channels + 2];
      } else if (colourType === 0 || colourType === 4) {
        out[di] = out[di + 1] = out[di + 2] = line[x * channels];
      } else if (colourType === 3 && palette) {
        const p = line[x] * 3;
        out[di] = palette[p];
        out[di + 1] = palette[p + 1];
        out[di + 2] = palette[p + 2];
      }
    }
    prev.set(line);
  }
  return { width, height, data: out };
}

/* --------------------------------------------------------------- colour ---- */

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

function rgbToLab(r, g, b) {
  const lr = srgbToLinear(r / 255);
  const lg = srgbToLinear(g / 255);
  const lb = srgbToLinear(b / 255);
  const x = lr * 0.4124 + lg * 0.3576 + lb * 0.1805;
  const y = lr * 0.2126 + lg * 0.7152 + lb * 0.0722;
  const z = lr * 0.0193 + lg * 0.1192 + lb * 0.9505;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x / 0.95047);
  const fy = f(y / 1.0);
  const fz = f(z / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIEDE2000 between two Lab colours. */
export function deltaE2000([L1, a1, b1], [L2, a2, b2]) {
  const kL = 1;
  const kC = 1;
  const kH = 1;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const a1p = a1 * (1 + G);
  const a2p = a2 * (1 + G);
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const h1p = Math.atan2(b1, a1p) + (Math.atan2(b1, a1p) < 0 ? 2 * Math.PI : 0);
  const h2p = Math.atan2(b2, a2p) + (Math.atan2(b2, a2p) < 0 ? 2 * Math.PI : 0);
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = h2p - h1p;
  if (C1p * C2p === 0) dhp = 0;
  else if (dhp > Math.PI) dhp -= 2 * Math.PI;
  else if (dhp < -Math.PI) dhp += 2 * Math.PI;
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(dhp / 2);
  const Lbp = (L1 + L2) / 2;
  const Cbp = (C1p + C2p) / 2;
  let hbp = h1p + h2p;
  if (C1p * C2p === 0) hbp = h1p + h2p;
  else if (Math.abs(h1p - h2p) > Math.PI) hbp = (h1p + h2p + 2 * Math.PI) / 2;
  else hbp = (h1p + h2p) / 2;
  const T =
    1 -
    0.17 * Math.cos(hbp - (30 * Math.PI) / 180) +
    0.24 * Math.cos(2 * hbp) +
    0.32 * Math.cos(3 * hbp + (6 * Math.PI) / 180) -
    0.2 * Math.cos(4 * hbp - (63 * Math.PI) / 180);
  const dTheta = ((30 * Math.PI) / 180) * Math.exp(-(((hbp - 275 * (Math.PI / 180)) / (25 * Math.PI)) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(2 * dTheta) * Rc;
  return Math.sqrt(
    (dLp / (kL * Sl)) ** 2 +
      (dCp / (kC * Sc)) ** 2 +
      (dHp / (kH * Sh)) ** 2 +
      Rt * (dCp / (kC * Sc)) * (dHp / (kH * Sh)),
  );
}

/* ---------------------------------------------------------- segmentation ---- */

function medianColor(img, points) {
  const rs = [];
  const gs = [];
  const bs = [];
  for (const [x, y] of points) {
    const i = (y * img.width + x) * 3;
    rs.push(img.data[i]);
    gs.push(img.data[i + 1]);
    bs.push(img.data[i + 2]);
  }
  const mid = (v) => v.sort((a, b) => a - b)[Math.floor(v.length / 2)];
  return [mid(rs), mid(gs), mid(bs)];
}

/** Foreground mask: anything far enough from the sampled page colour. */
function silhouette(img, threshold = 42) {
  const { width, height, data } = img;
  const bg = medianColor(img, [
    [2, 2],
    [width - 3, 2],
    [2, height - 3],
    [width - 3, height - 3],
    [width >> 1, 2],
  ]);
  const mask = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < mask.length; i += 1, p += 3) {
    const d = Math.abs(data[p] - bg[0]) + Math.abs(data[p + 1] - bg[1]) + Math.abs(data[p + 2] - bg[2]);
    mask[i] = d > threshold ? 1 : 0;
  }
  return { mask, bg };
}

/** Fill regions of background that are enclosed by the silhouette. */
function fillHoles(mask, width, height) {
  const outside = new Uint8Array(mask.length);
  const stack = [];
  const push = (x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = y * width + x;
    if (outside[i] || mask[i]) return;
    outside[i] = 1;
    stack.push(i);
  };
  for (let x = 0; x < width; x += 1) {
    push(x, 0);
    push(x, height - 1);
  }
  for (let y = 0; y < height; y += 1) {
    push(0, y);
    push(width - 1, y);
  }
  while (stack.length) {
    const p = stack.pop();
    const x = p % width;
    const y = (p / width) | 0;
    push(x - 1, y);
    push(x + 1, y);
    push(x, y - 1);
    push(x, y + 1);
  }
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) out[i] = mask[i] || !outside[i] ? 1 : 0;
  return out;
}

function bboxOf(mask, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask[y * width + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** Keep the largest connected component (drops card frames, stray text). */
function largestBlob(mask, width, height) {
  const label = new Int32Array(width * height).fill(-1);
  let best = -1;
  let bestSize = 0;
  let next = 0;
  const stack = [];
  for (let i = 0; i < mask.length; i += 1) {
    if (!mask[i] || label[i] >= 0) continue;
    const id = next++;
    let size = 0;
    stack.push(i);
    label[i] = id;
    while (stack.length) {
      const p = stack.pop();
      size += 1;
      const x = p % width;
      const y = (p / width) | 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const q = ny * width + nx;
          if (!mask[q] || label[q] >= 0) continue;
          label[q] = id;
          stack.push(q);
        }
      }
    }
    if (size > bestSize) {
      bestSize = size;
      best = id;
    }
  }
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) out[i] = label[i] === best ? 1 : 0;
  return out;
}

/* ------------------------------------------------------------- landmarks ---- */

/** Coarse colour classes used to locate features on both images. */
function classify(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const v = max / 255;
  const s = max === 0 ? 0 : (max - min) / max;
  let h = 0;
  if (max !== min) {
    if (max === r) h = ((g - b) / (max - min) + 6) % 6;
    else if (max === g) h = (b - r) / (max - min) + 2;
    else h = (r - g) / (max - min) + 4;
    h *= 60;
  }
  if (v < 0.42) return "dark";
  if (v < 0.62 && s > 0.3 && h < 55) return "dark"; // warm iris reads as dark
  if (v > 0.66 && s < 0.34) return "cream";
  if (h >= 70 && h <= 170 && s > 0.18) return "green";
  if (s > 0.22 && (h < 22 || h > 340) && v > 0.55) return "pink";
  if (h >= 18 && h < 46 && s > 0.35) return "orange";
  if (h >= 18 && h < 60 && s > 0.25 && v <= 0.8) return "brown";
  return "other";
}

function blobsOfClass(img, mask, klass, { minArea = 12, limit = 3 } = {}) {
  const { width, height, data } = img;
  const hit = new Uint8Array(width * height);
  for (let i = 0; i < hit.length; i += 1) {
    if (!mask[i]) continue;
    const p = i * 3;
    hit[i] = classify(data[p], data[p + 1], data[p + 2]) === klass ? 1 : 0;
  }
  const filled = fillHoles(hit, width, height);
  const label = new Int32Array(width * height).fill(-1);
  const blobs = [];
  const stack = [];
  let next = 0;
  for (let i = 0; i < filled.length; i += 1) {
    if (!filled[i] || label[i] >= 0) continue;
    const id = next++;
    let n = 0;
    let sx = 0;
    let sy = 0;
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    stack.push(i);
    label[i] = id;
    while (stack.length) {
      const p = stack.pop();
      const x = p % width;
      const y = (p / width) | 0;
      n += 1;
      sx += x;
      sy += y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const q = ny * width + nx;
          if (!filled[q] || label[q] >= 0) continue;
          label[q] = id;
          stack.push(q);
        }
      }
    }
    if (n >= minArea) {
      blobs.push({ area: n, cx: sx / n, cy: sy / n, w: maxX - minX + 1, h: maxY - minY + 1, minY, maxY });
    }
  }
  blobs.sort((a, b) => b.area - a.area);
  return blobs.slice(0, limit);
}

/**
 * Landmarks in a normalized frame: every length is a fraction of the character
 * height, every position is a fraction of the character bbox.
 */
function landmarks(img, mask, box) {
  const out = {};
  const norm = (blob) => ({
    cx: (blob.cx - box.x) / box.w,
    cy: (blob.cy - box.y) / box.h,
    w: blob.w / box.w,
    h: blob.h / box.h,
    area: blob.area / (box.w * box.h),
  });
  const eyes = blobsOfClass(img, mask, "dark", { minArea: 20, limit: 4 }).map(norm);
  if (eyes.length >= 2) {
    const [a, b] = eyes.slice(0, 2).sort((p, q) => p.cx - q.cx);
    out.eyeL = a;
    out.eyeR = b;
    out.eyeGap = b.cx - a.cx - (a.w + b.w) / 2;
    out.eyeY = (a.cy + b.cy) / 2;
    out.eyeW = (a.w + b.w) / 2;
    out.eyeH = (a.h + b.h) / 2;
  }
  const pink = blobsOfClass(img, mask, "pink", { minArea: 12, limit: 8 }).map(norm);
  if (pink.length) {
    // inner ears are the pink blobs in the top third, blush in the middle band,
    // the nose is the central blob just above the scarf
    const ears = pink.filter((p) => p.cy < 0.34).sort((p, q) => q.area - p.area).slice(0, 2);
    if (ears.length >= 2) {
      const sorted = ears.sort((p, q) => p.cx - q.cx);
      out.earL = sorted[0];
      out.earR = sorted[1];
      out.earY = (sorted[0].cy + sorted[1].cy) / 2;
      out.earD = (sorted[0].w + sorted[1].w) / 2;
      out.earX = (sorted[0].cx + sorted[1].cx) / 2;
    }
    const mid = pink.filter((p) => p.cy >= 0.34 && p.cy < 0.66);
    const nose = mid.filter((p) => Math.abs(p.cx - (out.earX ?? 0.5)) < 0.12).sort((p, q) => q.area - p.area)[0];
    if (nose) out.nose = nose;
    const blush = mid.filter((p) => p !== nose && Math.abs(p.cx - 0.5) > 0.1);
    if (blush.length) {
      out.blushArea = blush.reduce((s, p) => s + p.area, 0);
      out.blushY = blush.reduce((s, p) => s + p.cy, 0) / blush.length;
      out.blushX = blush.reduce((s, p) => s + p.cx, 0) / blush.length;
    }
  }
  const green = blobsOfClass(img, mask, "green", { minArea: 40, limit: 2 }).map(norm);
  if (green.length) {
    out.scarfTop = green[0].cy - green[0].h / 2;
    out.scarfW = green[0].w;
  }
  const cream = blobsOfClass(img, mask, "cream", { minArea: 60, limit: 3 }).map(norm);
  if (cream.length) out.creamArea = cream.reduce((s, p) => s + p.area, 0);
  return out;
}

/* ------------------------------------------------------------- alignment ---- */

function resampleNearest(img, box, heightOut) {
  const scale = heightOut / box.h;
  const width = Math.round(box.w * scale);
  const out = new Uint8Array(width * heightOut * 3);
  for (let y = 0; y < heightOut; y += 1) {
    const sy = Math.min(img.height - 1, box.y + Math.floor(y / scale));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(img.width - 1, box.x + Math.floor(x / scale));
      const si = (sy * img.width + sx) * 3;
      const di = (y * width + x) * 3;
      out[di] = img.data[si];
      out[di + 1] = img.data[si + 1];
      out[di + 2] = img.data[si + 2];
    }
  }
  return { width, height: heightOut, data: out };
}

function maskFor(img, threshold) {
  const { mask } = silhouette(img, threshold);
  return fillHoles(largestBlob(mask, img.width, img.height), img.width, img.height);
}

export function compare(refImg, testImg, { height = 480, thresholdRef = 42, thresholdTest = 42 } = {}) {
  const refMask = maskFor(refImg, thresholdRef);
  const testMask = maskFor(testImg, thresholdTest);
  const refBox = bboxOf(refMask, refImg.width, refImg.height);
  const testBox = bboxOf(testMask, testImg.width, testImg.height);

  const refS = resampleNearest(refImg, refBox, height);
  const testS = resampleNearest(testImg, testBox, height);
  const refSm = maskFor(refS, thresholdRef);
  const testSm = maskFor(testS, thresholdTest);
  const refSBox = bboxOf(refSm, refS.width, refS.height);
  const testSBox = bboxOf(testSm, testS.width, testS.height);

  // Align horizontally on the silhouette centroid, vertically on the top edge.
  const width = Math.max(refS.width, testS.width) + 24;
  const ox = Math.round((width - testS.width) / 2);
  const shiftRef = Math.round((width - refS.width) / 2);

  let inter = 0;
  let union = 0;
  const deltas = [];
  const canvas = new Uint8Array(width * height * 3).fill(255);
  const heat = new Uint8Array(width * height * 3).fill(255);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const rx = x - shiftRef;
      const tx = x - ox;
      const ri = rx >= 0 && rx < refS.width ? y * refS.width + rx : -1;
      const ti = tx >= 0 && tx < testS.width ? y * testS.width + tx : -1;
      const rIn = ri >= 0 && refSm[ri] && y >= refSBox.y && y < refSBox.y + refSBox.h;
      const tIn = ti >= 0 && testSm[ti] && y >= testSBox.y && y < testSBox.y + testSBox.h;
      if (rIn || tIn) union += 1;
      if (rIn && tIn) {
        inter += 1;
        const rp = ri * 3;
        const tp = ti * 3;
        deltas.push(
          deltaE2000(
            rgbToLab(refS.data[rp], refS.data[rp + 1], refS.data[rp + 2]),
            rgbToLab(testS.data[tp], testS.data[tp + 1], testS.data[tp + 2]),
          ),
        );
      }
      const di = (y * width + x) * 3;
      if (rIn && tIn) {
        const rp = ri * 3;
        const tp = ti * 3;
        const d = deltaE2000(
          rgbToLab(refS.data[rp], refS.data[rp + 1], refS.data[rp + 2]),
          rgbToLab(testS.data[tp], testS.data[tp + 1], testS.data[tp + 2]),
        );
        const t = Math.min(1, d / 40);
        heat[di] = Math.round(120 + 135 * t);
        heat[di + 1] = Math.round(220 - 200 * t);
        heat[di + 2] = Math.round(255 - 235 * t);
        if (false) {
        }
      }
      if (rIn && tIn) {
        canvas[di] = 225;
        canvas[di + 1] = 210;
        canvas[di + 2] = 120;
      } else if (rIn) {
        canvas[di] = 60;
        canvas[di + 1] = 160;
        canvas[di + 2] = 90;
      } else if (tIn) {
        canvas[di] = 220;
        canvas[di + 1] = 70;
        canvas[di + 2] = 60;
      }
    }
  }
  // silhouette width profile: how wide each figure is at a given height
  const profile = (m, box, w) => {
    const rows = {};
    for (const f of [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95]) {
      const y = Math.min(box.y + box.h - 1, Math.round(box.y + f * (box.h - 1)));
      let minX = -1;
      let maxX = -1;
      for (let x = 0; x < w; x += 1) {
        if (!m[y * w + x]) continue;
        if (minX < 0) minX = x;
        maxX = x;
      }
      rows[f] = minX < 0 ? 0 : (maxX - minX + 1) / box.w;
    }
    return rows;
  };
  const refProfile = profile(refSm, refSBox, refS.width);
  const testProfile = profile(testSm, testSBox, testS.width);

  deltas.sort((a, b) => a - b);
  const mean = deltas.reduce((s, d) => s + d, 0) / (deltas.length || 1);
  const p95 = deltas.length ? deltas[Math.floor(deltas.length * 0.95)] : 0;

  return {
    iou: inter / (union || 1),
    deltaE: { mean, p95, max: deltas[deltas.length - 1] ?? 0 },
    ref: landmarks(refImg, refMask, refBox),
    test: landmarks(testImg, testMask, testBox),
    boxes: { ref: refBox, test: testBox },
    aspect: { ref: refBox.w / refBox.h, test: testBox.w / testBox.h },
    profile: { ref: refProfile, test: testProfile },
    canvas: { width, height, data: canvas },
    heat: { width, height, data: heat },
  };
}

/* ------------------------------------------------------------------ cli ---- */

const FLAGS = new Map();
const args = process.argv.slice(2);
const positional = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith("--")) FLAGS.set(args[i].slice(2), args[i + 1]?.startsWith("--") ? true : (i += 1, args[i]));
  else positional.push(args[i]);
}

if (positional.length >= 2) {
  const refImg = decodePng(await readFile(positional[0]));
  const testImg = decodePng(await readFile(positional[1]));
  const result = compare(refImg, testImg);
  const overlay = FLAGS.get("overlay");
  if (overlay) await writeFile(overlay, encodePng(result.canvas));
  const heatOut = FLAGS.get("heat");
  if (heatOut) await writeFile(heatOut, encodePng(result.heat));
  const json = FLAGS.get("json");
  if (json) {
    await writeFile(
      json,
      JSON.stringify(
        { iou: result.iou, deltaE: result.deltaE, ref: result.ref, test: result.test, boxes: result.boxes },
        null,
        2,
      ),
    );
  }
  if (!FLAGS.get("quiet")) {
    const pct = (v) => (v === undefined ? "—" : v.toFixed(3));
    console.log(`silhouette IoU ${result.iou.toFixed(3)}   ΔE2000 mean ${result.deltaE.mean.toFixed(1)}  p95 ${result.deltaE.p95.toFixed(1)}  max ${result.deltaE.max.toFixed(1)}`);
    console.log(`aspect (w/h)   ref ${result.aspect.ref.toFixed(3)}   measured ${result.aspect.test.toFixed(3)}`);
    const p = (o) => [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95].map((f) => o[f].toFixed(2)).join(" ");
    console.log(`width@            .05  .10  .20  .30  .40  .50  .60  .70  .80  .90  .95`);
    console.log(`  ref            ${p(result.profile.ref)}`);
    console.log(`  me             ${p(result.profile.test)}`);
    console.log(`\n${"landmark".padEnd(12)}${"ref".padEnd(22)}measured`);
    const keys = ["eyeW", "eyeH", "eyeY", "eyeGap", "nose", "earD", "earY", "earX", "scarfTop", "scarfW", "creamArea", "blushArea", "blushY", "blushX"];
    for (const key of keys) {
      const r = result.ref[key];
      const t = result.test[key];
      const fmt = (v) =>
        v === undefined
          ? "—"
          : typeof v === "number"
            ? pct(v)
            : `(${pct(v.cx)}, ${pct(v.cy)}) ${pct(v.w)}x${pct(v.h)}`;
      console.log(`${key.padEnd(12)}${fmt(r).padEnd(22)}${fmt(t)}`);
    }
  }
}
