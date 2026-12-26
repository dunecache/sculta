/**
 * Headless previewer: rasterise a colored GLB to PNG with vertex colours,
 * a warm key light, a sky fill and a contact shadow — the "cozy" look of the
 * fork spec (section 9), with no GPU and no browser.
 *
 * Usage: node tools/preview.mjs <in.glb> <out.png> [--view front|three_quarter|side|back|top] [--matte]
 */

import { readFile, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { parseGlb, readParts } from "../src/glb.js";

function toModelSpace(part) {
  const p = part.positions;
  const n = part.normals;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i];
    const y = p[i + 1];
    const z = p[i + 2];
    p[i] = x;
    p[i + 1] = -z;
    p[i + 2] = y;
  }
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

/** read COLOR_0 per vertex, as linear RGB. */
function readColors(glb, parts) {
  const { json, bin } = glb;
  const out = new Map();
  for (const node of json.nodes ?? []) {
    if (node.mesh === undefined) continue;
    const mesh = json.meshes[node.mesh];
    const name = node.name ?? mesh.name;
    const primitive = mesh.primitives[0];
    if (!primitive?.attributes?.COLOR_0) continue;
    const accessor = json.accessors[primitive.attributes.COLOR_0];
    const view = json.bufferViews[accessor.bufferView];
    const base = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const values = new Float32Array(accessor.count * 3);
    for (let i = 0; i < accessor.count * 3; i += 1) {
      values[i] = dv.getFloat32(base + i * 4, true);
    }
    out.set(name, values);
    void parts;
  }
  return out;
}

const VIEWS = {
  front: [0, -1, 0.1],
  three_quarter: [-0.75, -1, 0.25],
  side: [-1, 0, 0.1],
  back: [0, 1, 0.15],
  top: [0, -0.3, 1],
};

function normalise(v) {
  const len = Math.hypot(...v) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const toSrgb = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

/**
 * @param {{parts: any[], colors: Map<string, Float32Array>}} scene
 * @param {{width?: number, height?: number, view?: keyof typeof VIEWS, background?: [number,number,number]}} opts
 */
/** Lighting rig defaults; `--light` overrides any subset (see tools/fit-light.mjs). */
export const DEFAULT_LIGHT = {
  key: [-0.5, -0.9, 0.75],
  keyW: 0.635,
  keyTint: [1.0, 0.982, 0.955],
  fill: [0.4, 0.5, 0.9],
  fillW: 0.35,
  fillTint: [1.0, 1.0, 1.0],
  bounce: [0.0, -0.62, -0.79],
  bounceW: 0.34,
  bounceTint: [1.0, 0.955, 0.88],
  ambient: 0.52,
  ambientTint: [1.0, 0.958, 0.8725],
  exposure: 0.9,
  ao: 0.5,
};

export function renderToRgba(scene, opts = {}) {
  const width = opts.width ?? 720;
  const height = opts.height ?? 900;
  const ss = 2; // supersampling
  const W = width * ss;
  const H = height * ss;
  const image = new Float32Array(W * H * 3);
  const depth = new Float32Array(W * H).fill(Infinity);

  // background: soft vertical gradient (paper -> sky). `matte` swaps in a flat
  // page and drops the contact shadow so `compare.mjs` gets an exact silhouette.
  const matte = Boolean(opts.matte);
  const light = opts.light;
  const bgTop = opts.background ?? [0.86, 0.94, 0.97];
  const bgBottom = matte ? bgTop : [0.99, 0.96, 0.9];
  for (let y = 0; y < H; y += 1) {
    const t = matte ? 0 : y / H;
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      image[i] = bgTop[0] + (bgBottom[0] - bgTop[0]) * t;
      image[i + 1] = bgTop[1] + (bgBottom[1] - bgTop[1]) * t;
      image[i + 2] = bgTop[2] + (bgBottom[2] - bgTop[2]) * t;
    }
  }

  // auto-frame the model: centre + margin from the real bounds
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const part of scene.parts) {
    const p = part.positions;
    for (let i = 0; i < p.length; i += 3) {
      for (let a = 0; a < 3; a += 1) {
        if (p[i + a] < bounds.min[a]) bounds.min[a] = p[i + a];
        if (p[i + a] > bounds.max[a]) bounds.max[a] = p[i + a];
      }
    }
  }
  const centre = [0, 1, 2].map((a) => (bounds.min[a] + bounds.max[a]) / 2);
  const size = [0, 1, 2].map((a) => bounds.max[a] - bounds.min[a]);
  const viewDir = normalise(VIEWS[opts.view ?? "three_quarter"]);
  const distance = 4;
  const eye = [
    centre[0] + viewDir[0] * distance,
    centre[1] + viewDir[1] * distance,
    centre[2] + viewDir[2] * distance,
  ];
  const target = centre;
  const forward = normalise([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]);
  const right = normalise(cross(forward, [0, 0, 1]));
  const up = cross(right, forward);
  const halfHeight = Math.max(size[2], size[0], size[1]) * 0.58;
  const scale = (Math.min(W, H) * distance) / (2 * halfHeight);

  // lights: warm key from the upper front-left, cool sky fill from above, plus
  // a small bounce from below so downward-facing surfaces (muzzle, chin, paws)
  // keep their colour instead of going grey. Weights/tints are data so the
  // shading can be fitted against the reference sheet with tools/fit-light.mjs.
  const L = { ...DEFAULT_LIGHT, ...(light || {}) };
  const key = normalise(L.key);
  const fill = normalise(L.fill);
  const bounce = normalise(L.bounce);

  const project = (p) => {
    const dx = p[0] - eye[0];
    const dy = p[1] - eye[1];
    const dz = p[2] - eye[2];
    const z = dx * forward[0] + dy * forward[1] + dz * forward[2];
    const x = dx * right[0] + dy * right[1] + dz * right[2];
    const y = dx * up[0] + dy * up[1] + dz * up[2];
    return [W / 2 + (x / z) * scale, H / 2 - (y / z) * scale, z];
  };

  const shadowY = 0.0;
  for (const part of scene.parts) {
    const colors = scene.colors.get(part.name);
    const { positions, normals, indices } = part;
    for (let t = 0; t < indices.length; t += 3) {
      const idx = [indices[t], indices[t + 1], indices[t + 2]];
      const pts = idx.map((i) => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]]);
      const proj = pts.map(project);
      if (proj.some((p) => p[2] <= 0.05)) continue;
      // face normal for lighting
      const e1 = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]];
      const e2 = [pts[2][0] - pts[0][0], pts[2][1] - pts[0][1], pts[2][2] - pts[0][2]];
      const fn = normalise(cross(e1, e2));
      const facing = [fn[0], fn[1], fn[2]];
      const viewSign = dot(facing, [-forward[0], -forward[1], -forward[2]]);
      const shade = Math.abs(viewSign) < 0.02 ? facing : viewSign > 0 ? facing : facing.map((v) => -v);
      // vertex normals are interpolated per pixel (Gouraud), so a low-poly
      // build still shades smoothly — flat per-face lighting made the facets
      // read as hard bands against the sheet's soft airbrushed look.
      const n0 = [normals[idx[0] * 3], normals[idx[0] * 3 + 1], normals[idx[0] * 3 + 2]];
      const n1 = [normals[idx[1] * 3], normals[idx[1] * 3 + 1], normals[idx[1] * 3 + 2]];
      const n2 = [normals[idx[2] * 3], normals[idx[2] * 3 + 1], normals[idx[2] * 3 + 2]];
      const hasNormals = n0[0] * n0[0] + n0[1] * n0[1] + n0[2] * n0[2] > 1e-6;
      const viewDir = [-forward[0], -forward[1], -forward[2]];
      const shadePixel = (nx, ny, nz, out) => {
        const len = Math.hypot(nx, ny, nz);
        if (len < 1e-6) {
          nx = shade[0];
          ny = shade[1];
          nz = shade[2];
        } else {
          nx /= len;
          ny /= len;
          nz /= len;
          if (nx * viewDir[0] + ny * viewDir[1] + nz * viewDir[2] < 0) {
            nx = -nx;
            ny = -ny;
            nz = -nz;
          }
        }
        const lambert = Math.max(0, nx * key[0] + ny * key[1] + nz * key[2]);
        const sky = Math.max(0, nx * fill[0] + ny * fill[1] + nz * fill[2]);
        const lift = Math.max(0, nx * bounce[0] + ny * bounce[1] + nz * bounce[2]);
        out[0] =
          (L.ambient * L.ambientTint[0] +
            lambert * L.keyW * L.keyTint[0] +
            sky * L.fillW * L.fillTint[0] +
            lift * L.bounceW * L.bounceTint[0]) *
          L.exposure;
        out[1] =
          (L.ambient * L.ambientTint[1] +
            lambert * L.keyW * L.keyTint[1] +
            sky * L.fillW * L.fillTint[1] +
            lift * L.bounceW * L.bounceTint[1]) *
          L.exposure;
        out[2] =
          (L.ambient * L.ambientTint[2] +
            lambert * L.keyW * L.keyTint[2] +
            sky * L.fillW * L.fillTint[2] +
            lift * L.bounceW * L.bounceTint[2]) *
          L.exposure;
      };
      const lit = [0, 0, 0];

      // barycentric rasterisation
      const [p0, p1, p2] = proj;
      const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0])));
      const maxX = Math.min(W - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
      const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1])));
      const maxY = Math.min(H - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));
      const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
      if (Math.abs(area) < 1e-9) continue;
      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          const px = x + 0.5;
          const py = y + 0.5;
          const w0 = ((p1[0] - px) * (p2[1] - py) - (p2[0] - px) * (p1[1] - py)) / area;
          const w1 = ((p2[0] - px) * (p0[1] - py) - (p0[0] - px) * (p2[1] - py)) / area;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * p0[2] + w1 * p1[2] + w2 * p2[2];
          const di = y * W + x;
          if (z >= depth[di]) continue;
          depth[di] = z;
          let r;
          let g;
          let b;
          if (colors) {
            r = colors[idx[0] * 3] * w0 + colors[idx[1] * 3] * w1 + colors[idx[2] * 3] * w2;
            g = colors[idx[0] * 3 + 1] * w0 + colors[idx[1] * 3 + 1] * w1 + colors[idx[2] * 3 + 1] * w2;
            b = colors[idx[0] * 3 + 2] * w0 + colors[idx[1] * 3 + 2] * w1 + colors[idx[2] * 3 + 2] * w2;
          } else {
            r = 0.8;
            g = 0.8;
            b = 0.8;
          }
          if (hasNormals) {
            shadePixel(
              n0[0] * w0 + n1[0] * w1 + n2[0] * w2,
              n0[1] * w0 + n1[1] * w1 + n2[1] * w2,
              n0[2] * w0 + n1[2] * w1 + n2[2] * w2,
              lit,
            );
          } else {
            shadePixel(0, 0, 0, lit);
          }
          image[di * 3] = r * lit[0];
          image[di * 3 + 1] = g * lit[1];
          image[di * 3 + 2] = b * lit[2];
        }
      }
    }
  }

  // ambient occlusion: a cheap depth-crease darkener. Anything tucked behind a
  // nearer surface within a few pixels is in a crevice — that is what draws the
  // sheet's soft separation lines between arm and belly, foot and body, eye and
  // muzzle, and it costs one pass over the depth buffer.
  const AO = L.ao ?? 0.5;
  if (AO > 0) {
    const R = 5;
    const offs = [];
    for (let dy = -R; dy <= R; dy += 1) {
      for (let dx = -R; dx <= R; dx += 1) {
        const dd = dx * dx + dy * dy;
        if (dd === 0 || dd > R * R) continue;
        offs.push([dx, dy, Math.sqrt(dd)]);
      }
    }
    const shaded = Float32Array.from(image);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const di = y * W + x;
        const d = depth[di];
        if (!Number.isFinite(d)) continue;
        let occlusion = 0;
        for (let k = 0; k < offs.length; k += 1) {
          const nx = x + offs[k][0];
          const ny = y + offs[k][1];
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const dn = depth[ny * W + nx];
          if (!Number.isFinite(dn)) continue;
          const gap = d - dn;
          if (gap <= 0) continue;
          // weight by proximity so the ring's outer edge fades out
          const w = 1 - offs[k][2] / R;
          occlusion = Math.max(occlusion, Math.min(1, (gap / (0.035 * d)) * w));
        }
        const f = 1 - AO * occlusion;
        shaded[di * 3] = image[di * 3] * f;
        shaded[di * 3 + 1] = image[di * 3 + 1] * f;
        shaded[di * 3 + 2] = image[di * 3 + 2] * f;
      }
    }
    image.set(shaded);
  }

  // contact shadow: darken the ground plane under the silhouette
  if (!matte)
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const di = y * W + x;
      if (Number.isFinite(depth[di])) continue;
      // approximate: find silhouette footprint from the nearest projected z=0 point
      const t = Math.max(0, 1 - Math.abs(x / W - 0.5) * 3.2) * Math.max(0, 1 - Math.abs(y / H - 0.86) * 8);
      const shade = 0.55 - 0.3 * t;
      image[di * 3] *= shade + 0.45;
      image[di * 3 + 1] *= shade + 0.45;
      image[di * 3 + 2] *= shade + 0.45;
    }
  }
  void shadowY;

  // downsample + sRGB
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        for (let sx = 0; sx < ss; sx += 1) {
          const i = ((y * ss + sy) * W + (x * ss + sx)) * 3;
          r += image[i];
          g += image[i + 1];
          b += image[i + 2];
        }
      }
      const n = ss * ss;
      out[(y * width + x) * 3] = Math.round(Math.min(1, Math.max(0, toSrgb(r / n))) * 255);
      out[(y * width + x) * 3 + 1] = Math.round(Math.min(1, Math.max(0, toSrgb(g / n))) * 255);
      out[(y * width + x) * 3 + 2] = Math.round(Math.min(1, Math.max(0, toSrgb(b / n))) * 255);
    }
  }
  return { width, height, data: out };
}

/* ------------------------------------------------------------------ PNG --- */

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodePng({ width, height, data }) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 3 + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * width * 3, width * 3).copy(
      raw,
      y * (width * 3 + 1) + 1,
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Load a colored GLB into the { parts, colors } the renderer wants. */
export async function loadScene(path) {
  const bytes = new Uint8Array(await readFile(path));
  const glb = parseGlb(bytes);
  const parts = readParts(glb).map(toModelSpace);
  const colors = readColors(glb, parts);
  return { parts, colors };
}

/** Load a colored GLB and render it. */
export async function previewGlb(
  path,
  outPath,
  { view = "three_quarter", width = 720, height = 900, matte = false, light = null } = {},
) {
  const scene = await loadScene(path);
  const png = encodePng(renderToRgba(scene, { view, width, height, matte, light }));
  if (outPath) await writeFile(outPath, png);
  return png;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const positional = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
  const [input, output] = positional;
  if (!input || !output) {
    console.error("usage: node tools/preview.mjs <in.glb> <out.png> [--view front|three_quarter|side|back|top] [--matte]");
    process.exit(1);
  }
  const viewIndex = argv.indexOf("--view");
  const lightIndex = argv.indexOf("--light");
  await previewGlb(input, output, {
    view: viewIndex >= 0 ? argv[viewIndex + 1] : "three_quarter",
    matte: argv.includes("--matte"),
    light: lightIndex >= 0 ? JSON.parse(argv[lightIndex + 1]) : null,
  });
  console.log(`wrote ${output}`);
}
