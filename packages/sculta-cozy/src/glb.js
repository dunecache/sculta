/**
 * Minimal, dependency-free GLB (glTF 2.0 binary) reader/writer.
 *
 * We only need what Sculta exports (POSITION/NORMAL/indices per part node) plus
 * the ability to append `COLOR_0` accessors and per-part materials, which is
 * how the fork lands corner colours in a GLB without touching the Rust kernel.
 */

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const COMPONENT = {
  5120: { size: 1, get: (v) => v.getInt8(v.byteOffset, true), ctor: Int8Array },
  5121: { size: 1, get: (v) => v.getUint8(v.byteOffset), ctor: Uint8Array },
  5122: { size: 2, get: (v) => v.getInt16(v.byteOffset, true), ctor: Int16Array },
  5123: { size: 2, get: (v) => v.getUint16(v.byteOffset, true), ctor: Uint16Array },
  5125: { size: 4, get: (v) => v.getUint32(v.byteOffset, true), ctor: Uint32Array },
  5126: { size: 4, get: (v) => v.getFloat32(v.byteOffset, true), ctor: Float32Array },
};

const TYPE_COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

/** @param {Uint8Array} bytes */
export function parseGlb(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) throw new Error("not a GLB file");
  const version = view.getUint32(4, true);
  if (version !== 2) throw new Error(`unsupported GLB version ${version}`);
  const total = view.getUint32(8, true);
  let offset = 12;
  let json = null;
  let bin = new Uint8Array(0);
  while (offset < total) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(data));
    else if (type === CHUNK_BIN) bin = data;
    offset += 8 + length;
  }
  if (!json) throw new Error("GLB has no JSON chunk");
  return { json, bin, version };
}

function readAccessor(json, bin, index) {
  const accessor = json.accessors[index];
  const count = accessor.count;
  const components = TYPE_COUNT[accessor.type] ?? 1;
  const comp = COMPONENT[accessor.componentType];
  if (!comp) throw new Error(`unsupported accessor component type ${accessor.componentType}`);
  const out = new Float64Array(count * components);
  if (accessor.bufferView === undefined) return { data: out, count, components, accessor };
  const bufferView = json.bufferViews[accessor.bufferView];
  const base = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const stride = bufferView.byteStride ?? components * comp.size;
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const tmp = new DataView(new ArrayBuffer(comp.size));
  for (let i = 0; i < count; i += 1) {
    for (let c = 0; c < components; c += 1) {
      const at = base + i * stride + c * comp.size;
      for (let b = 0; b < comp.size; b += 1) tmp.setUint8(b, dv.getUint8(at + b));
      out[i * components + c] = comp.get(tmp);
    }
  }
  return { data: out, count, components, accessor };
}

function identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

/** Column-major TRS -> matrix, matching glTF conventions. */
function nodeMatrix(node) {
  if (node.matrix) return node.matrix;
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

function applyMatrix(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/**
 * Read every mesh node as a flat part.
 * Positions stay in glTF space (Y-up); `cozy` helpers convert to model space.
 * @param {{json: any, bin: Uint8Array}} glb
 */
export function readParts(glb) {
  const { json, bin } = glb;
  /** @type {any[]} */
  const parts = [];
  const scene = json.scenes?.[json.scene ?? 0];
  const roots = scene?.nodes ?? json.nodes?.map((_, i) => i) ?? [];
  const walk = (index, parentMatrix) => {
    const node = json.nodes[index];
    if (!node) return;
    const matrix = multiply(parentMatrix, nodeMatrix(node));
    if (node.mesh !== undefined) {
      const mesh = json.meshes[node.mesh];
      /** @type {number[]} */
      const positions = [];
      /** @type {number[]} */
      const normals = [];
      /** @type {number[]} */
      const indices = [];
      for (const primitive of mesh.primitives) {
        if (primitive.mode !== undefined && primitive.mode !== 4) {
          throw new Error(`part '${mesh.name}' uses non-triangle primitive mode ${primitive.mode}`);
        }
        const pos = readAccessor(json, bin, primitive.attributes.POSITION);
        const nrm = primitive.attributes.NORMAL === undefined
          ? null
          : readAccessor(json, bin, primitive.attributes.NORMAL);
        const base = positions.length / 3;
        for (let i = 0; i < pos.count; i += 1) {
          const [x, y, z] = applyMatrix(
            matrix,
            pos.data[i * 3],
            pos.data[i * 3 + 1],
            pos.data[i * 3 + 2],
          );
          positions.push(x, y, z);
          if (nrm) normals.push(nrm.data[i * 3], nrm.data[i * 3 + 1], nrm.data[i * 3 + 2]);
          else normals.push(0, 0, 0);
        }
        if (primitive.indices === undefined) {
          for (let i = 0; i < pos.count; i += 1) indices.push(base + i);
        } else {
          const idx = readAccessor(json, bin, primitive.indices);
          for (let i = 0; i < idx.count; i += 1) indices.push(base + idx.data[i]);
        }
      }
      parts.push({
        name: node.name ?? mesh.name ?? `part_${index}`,
        positions,
        normals,
        indices,
        vertexCount: positions.length / 3,
        triangleCount: indices.length / 3,
        extras: node.extras?.sculta ?? null,
      });
    }
    for (const child of node.children ?? []) walk(child, matrix);
  };
  for (const root of roots) walk(root, identity());
  return parts;
}

/** Model space (Z-up, metres) from glTF space (Y-up). */
export function toModelSpace(glb) {
  return (x, y, z) => [x, -z, y];
}

function align4(n) {
  return (n + 3) & ~3;
}

/**
 * Rebuild a GLB, adding `COLOR_0` (linear RGB float32) and one material per
 * part. Colours are supplied per part name as Float32Array of RGB triples in
 * linear space, one entry per vertex.
 *
 * @param {{json: any, bin: Uint8Array}} glb
 * @param {Map<string, Float32Array>} colorsByName
 * @param {Map<string, {name?: string, roughness: number, metallic: number}>} materialsByName
 */
export function writeColoredGlb(glb, colorsByName, materialsByName) {
  const json = structuredClone(glb.json);
  const chunks = [glb.bin];
  let cursor = glb.bin.byteLength;
  json.bufferViews = json.bufferViews ?? [];
  json.accessors = json.accessors ?? [];
  json.materials = json.materials ?? [];

  const materialIndex = new Map();
  for (const [partName, material] of materialsByName) {
    const index = json.materials.length;
    json.materials.push({
      name: `${partName}:${material.name ?? "plush"}`,
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: material.metallic ?? 0,
        roughnessFactor: material.roughness ?? 0.9,
      },
      doubleSided: false,
    });
    materialIndex.set(partName, index);
  }

  const scene = json.scenes?.[json.scene ?? 0];
  const nodeIndices = new Set(scene?.nodes ?? json.nodes?.map((_, i) => i) ?? []);
  const visit = (nodeIndex) => {
    const node = json.nodes[nodeIndex];
    if (!node) return;
    if (node.mesh !== undefined) {
      const mesh = json.meshes[node.mesh];
      const name = node.name ?? mesh.name;
      const colors = colorsByName.get(name);
      if (colors) {
        for (const primitive of mesh.primitives) {
          const count = json.accessors[primitive.attributes.POSITION].count;
          const data = new Float32Array(count * 3);
          for (let i = 0; i < count * 3; i += 1) data[i] = colors[i] ?? 1;
          const byteLength = data.byteLength;
          chunks.push(new Uint8Array(data.buffer, data.byteOffset, byteLength));
          const byteOffset = cursor;
          json.bufferViews.push({ buffer: 0, byteOffset, byteLength, target: 34962 });
          const accessorIndex = json.accessors.length;
          json.accessors.push({
            bufferView: json.bufferViews.length - 1,
            componentType: 5126,
            count,
            type: "VEC3",
            min: [0, 0, 0],
            max: [1, 1, 1],
          });
          // pad the running offset
          const pad = align4(byteLength) - byteLength;
          if (pad) chunks.push(new Uint8Array(pad));
          cursor += align4(byteLength);
          primitive.attributes = { ...primitive.attributes, COLOR_0: accessorIndex };
        }
      }
      if (materialIndex.has(name)) {
        for (const primitive of mesh.primitives) primitive.material = materialIndex.get(name);
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  // Only walk real scene roots; keep JSON order stable.
  for (const root of nodeIndices) visit(root);

  const binLength = cursor;
  json.buffers = [{ byteLength: binLength }];
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = align4(jsonBytes.byteLength) - jsonBytes.byteLength;
  const jsonPadded = new Uint8Array(jsonBytes.byteLength + jsonPad);
  jsonPadded.set(jsonBytes);
  jsonPadded.fill(0x20, jsonBytes.byteLength);

  const total = 12 + 8 + jsonPadded.byteLength + 8 + align4(binLength);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonPadded.byteLength, true);
  dv.setUint32(16, CHUNK_JSON, true);
  out.set(jsonPadded, 20);
  let at = 20 + jsonPadded.byteLength;
  dv.setUint32(at, align4(binLength), true);
  dv.setUint32(at + 4, CHUNK_BIN, true);
  at += 8;
  let binAt = at;
  for (const chunk of chunks) {
    out.set(chunk, binAt);
    binAt += chunk.byteLength;
  }
  return out;
}
