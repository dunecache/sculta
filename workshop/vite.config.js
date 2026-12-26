import { defineConfig } from "vite";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// The engine binary lives in the repo root; serve it without duplicating 3 MB
// of WASM into the workshop folder.
const wasmPath = resolve(here, "../wasm/sculta.wasm");

/**
 * Serves /sculta.wasm from the repository's own build output in dev, and emits
 * it into dist/ for a production build.
 */
function scultaWasm() {
  return {
    name: "sculta-wasm",
    configureServer(server) {
      server.middlewares.use("/sculta.wasm", (_req, res) => {
        if (!existsSync(wasmPath)) {
          res.statusCode = 404;
          res.end("wasm/sculta.wasm is missing — run `npm run build:wasm` in the repo root");
          return;
        }
        res.setHeader("Content-Type", "application/wasm");
        createReadStream(wasmPath).pipe(res);
      });
    },
    generateBundle() {
      if (!existsSync(wasmPath)) return;
      this.emitFile({
        type: "asset",
        fileName: "sculta.wasm",
        source: readFileSync(wasmPath),
      });
    },
  };
}

export default defineConfig({
  plugins: [scultaWasm()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    // The sandbox serves the app through a proxied preview host.
    allowedHosts: true,
    cors: true,
    fs: { allow: [here, resolve(here, "..")] },
  },
  worker: { format: "es" },
  optimizeDeps: {
    include: ["three"],
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1200,
  },
});
