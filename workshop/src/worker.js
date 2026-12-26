/**
 * Build worker: keeps the Sculta kernel and the cozy compiler off the main
 * thread, so sliders stay smooth while a 700 ms build runs.
 */

import { buildCozy } from "../../packages/sculta-cozy/src/index.js";

let enginePromise = null;

async function engine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const { loadSculta } = await import("../../lib/edge.mjs");
      const response = await fetch(new URL("/sculta.wasm", self.location.origin));
      if (!response.ok) {
        throw new Error(
          `could not load sculta.wasm (${response.status}) — is it built at the repo root?`,
        );
      }
      const bytes = await response.arrayBuffer();
      const module = await WebAssembly.compile(bytes);
      return loadSculta(module);
    })();
  }
  return enginePromise;
}

self.onmessage = async (event) => {
  const { type, requestId, source, params } = event.data ?? {};
  if (type !== "build") return;
  try {
    const sculta = await engine();
    const result = await buildCozy(source, {
      engine: sculta,
      params,
      budget: "character",
    });
    const glb = result.glb.buffer.slice(
      result.glb.byteOffset,
      result.glb.byteOffset + result.glb.byteLength,
    );
    self.postMessage(
      {
        type: "result",
        requestId,
        glb,
        stats: result.stats,
        parts: result.parts,
        warnings: result.warnings,
        anchors: result.anchors,
        code: result.code,
        style: result.style,
        bounds: result.bounds,
      },
      [glb],
    );
  } catch (error) {
    self.postMessage({
      type: "error",
      requestId,
      message: String(error?.message ?? error),
      code: error?.code ?? null,
      line: error?.line ?? null,
      part: error?.part ?? null,
    });
  }
};
