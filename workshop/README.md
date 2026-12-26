# Cappy Workshop

A Vite + three.js playground for the **sculta-cozy** extension: tune Cappy with
sliders and expression presets, watch the real Sculta kernel rebuild him, and
export a coloured GLB.

```bash
cd workshop
npm install
npm run dev     # http://localhost:5173
```

The dev server serves `wasm/sculta.wasm` straight from the repository root (see
`vite.config.js`), so there is no copy step and no second engine binary to keep
in sync. `npm run build` emits a static site to `workshop/dist/` with the WASM
included.

## What is on screen

- **Studio** — live model, five expression presets, seven proportion handles, the
  character triangle budget, build diagnostics and an anchor overlay.
- **Cozy script** — the editable source plus the compiled `Sculta-Pipe` that the
  kernel actually runs. Rebuild happens as you type (debounced).
- **What’s new** — a map of which fork features this build exercises, and what
  is deliberately left to the Rust crates.

Builds run in a Web Worker (`src/worker.js`) so dragging a slider never blocks
the render loop; the GLB comes back as a transferred `ArrayBuffer` and is
re-parsed by `GLTFLoader`.

## Files

| File | Role |
| --- | --- |
| `src/main.js` | UI wiring: sliders, presets, tabs, exports, worker protocol |
| `src/worker.js` | builds the model off-thread (`buildCozy` + engine cache) |
| `src/viewer.js` | cozy studio: warm key light, sky fill, contact shadow, turntable, anchors |
| `src/style.css` | paper-and-honey theme |
| `src/reference/cappy-sheet.webp` | the approved sheet, shown beside the model |

If the browser cannot create a WebGL context the studio degrades to
exports-only instead of failing.
