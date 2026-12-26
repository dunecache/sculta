/**
 * Runs the workshop's build worker *outside* a browser to prove the code path
 * the app uses (WebAssembly in a worker, transferable GLB, diagnostics).
 *
 *   node tests/cozy-worker.mjs
 */

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const wasmBytes = await readFile(resolve(root, "wasm/sculta.wasm"));
const source = await readFile(resolve(root, "packages/sculta-cozy/models/cappy.cozy"), "utf8");

let failures = 0;
let checks = 0;
function check(name, condition, detail = "") {
  checks += 1;
  if (condition) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** Minimal Worker global. */
const inbox = [];
globalThis.self = {
  location: { origin: "http://workshop.local" },
  postMessage: (message) => inbox.push(message),
  onmessage: null,
};
const requested = [];
globalThis.fetch = async (url) => {
  requested.push(String(url));
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
  };
};

await import(resolve(root, "workshop/src/worker.js"));

function next() {
  return new Promise((res) => {
    const wait = () => (inbox.length ? res(inbox.shift()) : setTimeout(wait, 5));
    wait();
  });
}

console.log("worker");
await self.onmessage({ data: { type: "build", requestId: 1, source, params: { head_size: 1.05 } } });
const built = await next();

check("worker fetched sculta.wasm", requested.some((url) => url.endsWith("/sculta.wasm")), requested.join(", "));
check("worker returned a GLB", built.type === "result" && built.glb instanceof ArrayBuffer);
if (built.type === "result") {
  const magic = new Uint8Array(built.glb.slice(0, 4));
  check("GLB magic", String.fromCharCode(...magic) === "glTF");
  check("params applied (budget respected)", built.stats.tris <= 20000, `${built.stats.tris}`);
  check("compiled code returned for the script tab", /smooth_add/.test(built.code));
  check("anchor map returned for the overlay", Object.keys(built.anchors).length >= 8);
} else {
  check("worker returned a result", false, built.message);
}

console.log("worker error path");
await self.onmessage({
  data: { type: "build", requestId: 2, source: 'style("tinywild")\nx = ellipsoid(0, 1, 1)\n', params: {} },
});
const failed = await next();
check("diagnostic code surfaced to the UI", failed.type === "error" && failed.code === "E_RANGE", JSON.stringify(failed).slice(0, 160));

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) process.exit(1);
