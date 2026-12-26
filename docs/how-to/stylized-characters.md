# How to build a stylized character with the cozy extension

Sculta's kernel is general-purpose: `sphere`, `bevel`, `smooth_add`, `remesh`.
The **`packages/sculta-cozy`** extension layer adds the vocabulary a soft
character needs — rounded ears, an SDF-fused muzzle, anchored eyes, per-corner
colour — and compiles it down to plain `Sculta-Pipe` so the real kernel still
does the geometry.

![Cappy built with sculta-cozy, rendered headless](../../assets/sculta-cozy-cappy.png)

This guide builds the male hamster from the “Cappy & Coco” sheet and shows how
to tune him interactively.

## 1. Open the workshop

```bash
cd workshop
npm install     # three.js + Vite only
npm run dev     # http://localhost:5173 — serves wasm/sculta.wasm from the repo root
```

The Studio tab shows the live model, five expression presets, proportion
sliders, the triangle budget, diagnostics and the anchor overlay. The **Cozy
script** tab contains the editable source and the compiled `Sculta-Pipe` it
produces.

Everything runs in a Web Worker: the first build compiles `wasm/sculta.wasm`
once, then each rebuild takes roughly 0.5–0.9 s for ~17 500 triangles.

## 2. Read the model

[`packages/sculta-cozy/models/cappy.cozy`](../../packages/sculta-cozy/models/cappy.cozy)
is a complete build. The important ideas, in order:

```cozy
style("tinywild")            # palette sampled from the approved sheet

head_size = 1.0              # a parameter: sliders override it, the file does not change
head_z = 0.86

skull  = ellipsoid(0.365 * head_size, 0.335 * head_size, 0.325 * head_size, at=(0, 0, head_z))
muzzle = ellipsoid(0.19 * head_size, 0.14 * head_size, 0.13 * head_size, at=(0, -0.235, head_z - 0.09))

head = blend(skull, muzzle, k=0.055 * head_size, res=64)
```

`blend()` is a real `smooth_add` with `k` as the blend distance in metres and
`res` controlling the SDF sampling — and therefore the triangle cost. `skull`
and `muzzle` disappear into the blend (they are emitted as local `_` parts), so
the character does not carry hidden internal surfaces.

## 3. Never guess depth again

The single biggest failure mode when an agent models a face is placing details
by trial and error. Anchors replace the guess with a measurement:

```cozy
eyes = pair(head, spread=0.29 * head_size, height=head_z + 0.035)

eye_l = ellipsoid(0.082, 0.055, 0.1) | color(eye) | mat("gloss_eye")
  | stick(head, eyes.left, sink=0.5)

glint_l_at = anchor(eye_l, "glint", dir=(-0.5, -1, 0.6))
glint_l = decal(eye_l, glint_l_at, ellipse, 0.055, lift=0.006)
```

- `pair()` casts two rays into the built head at `x = ±spread/2`, the given
  `height`, and returns the left/right surface anchors.
- `stick()` slides a part along the measured normal until `sink` (0–1) of its
  depth sits below the surface — `0.5` buries half the eye.
- `anchor(...)` + `decal(...)` place a glint on the *eye*, which itself moved in
  the same pass.
- `lift=` offsets along the normal (used by the mouth so the tube sits on the
  muzzle, not inside it).

Because the surface is measured, changing `head_size`, `ear_angle` or
`eye_size` re-seats every detail correctly instead of leaving the eyes floating.

## 4. Paint, don’t texture

```cozy
head = blend(skull, muzzle, k=0.055, res=64)
  | paint_region(ellipsoid(0.062, 0.19, 0.175, at=(0, -0.245, 0.875)), cream, soft=0.03)
  | paint_spot((-0.235, -0.245, 0.755), 0.105, pink, soft=0.95, strength=0.6)
  | bake_ao(strength=0.18)
```

Paint ops stack in order and evaluate **per corner**, then are written as linear
glTF `COLOR_0` with one PBR material per part. Later ops lie over earlier ones;
`bake_ao` darkens crevices from 1-ring curvature.

> Rule of thumb: `paint_*` is for soft gradients and patches (blaze, belly,
> blush). Anything thinner than the local triangle size — a mouth line, a
> glint, a whisker — should be **geometry** (a `tube` through anchored points, a
> `decal`, a tiny capsule), otherwise the mesh cannot resolve it.

## 5. Tune with parameters

```js
import { buildCozy } from "./packages/sculta-cozy/src/index.js";

const { glb, stats, warnings } = await buildCozy(source, {
  params: { head_size: 1.08, eye_open: 1.2, wink: 0, smile: 0.01 },
});
```

`params` overrides any scalar assignment in the script. The workshop uses five
presets this way:

| Expression | Handles |
| --- | --- |
| Happy | `eye_open 1.0`, `smile 0.004`, `blush 0.6` |
| Excited | `eye_open 1.18`, `smile 0.011`, `blush 0.85`, `ear_angle 31` |
| Wink | `wink 1` (closes the right eye), `smile 0.007` |
| Sad | `eye_open 0.78`, `smile -0.009`, `ear_angle 10` |
| Surprised | `eye_open 1.32`, `ear_angle 35` |

## 6. Export

Studio has **Download .glb** (coloured, PBR, Y-up, one node per part) and
**Snapshot .png**. From the shell:

```bash
node packages/sculta-cozy/tools/build-model.mjs \
  packages/sculta-cozy/models/cappy.cozy build/cappy.glb
node packages/sculta-cozy/tools/preview.mjs build/cappy.glb build/cappy.png --view front
```

The GLB opens in any glTF viewer with colours intact — `tests/cozy.mjs` verifies
that with three.js's `GLTFLoader` on every run.

## 7. When something fails

Builds are transactional: a diagnostic means no bytes were produced.

| Code | Fix |
| --- | --- |
| `E_RANGE` | a size, `soft`, `sink` or `segs` is outside its range (the message names the value) |
| `E_ANCHOR_MISS` | the ray missed, or the anchor targets a part that was merged by `blend()` — anchor to the blend result instead |
| `E_BLEND_SPLIT` | the blend produced disconnected pieces: raise `k` or overlap the inputs more |
| `E_COLOR_LOST` | a painted part was consumed before export |
| `E_FLOATING` | a part touches neither `z = 0` nor its assembly |
| `E_BUDGET` | coarsen `segs`/`rings`, raise `res`, or add `even_mesh(0.02)` |

## 8. What is still kernel work

The fork design also asks for corner colours that survive *inside* the Rust
booleans, hollow `revolve` profiles and budget enforcement in the core. Those
changes live in `crates/` and need a Rust toolchain; this extension gets the
same results for the character workflow by measuring and post-processing the
exported GLB. See [`packages/sculta-cozy/README.md`](../../packages/sculta-cozy/README.md#deliberate-limits).
