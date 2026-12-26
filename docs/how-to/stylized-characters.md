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
head_z = 0.775

skull = ellipsoid(0.34 * head_size, 0.3 * head_size, 0.292 * head_size, at=(0, 0.02, head_z))
jaw   = ellipsoid(0.442 * head_size, 0.292 * head_size, 0.208 * head_size, at=(0, -0.004, head_z - 0.178))

head = blend(skull, jaw, k=0.075 * head_size, res=72)
```

`blend()` is a real `smooth_add` with `k` as the blend distance in metres and
`res` controlling the SDF sampling — and therefore the triangle cost. `skull`
and `jaw` disappear into the blend (they are emitted as local `_` parts), so the
character does not carry hidden internal surfaces. Fusing a wide crown with a
fuller jaw is what gives the head the sheet’s rounded-trapezoid silhouette,
instead of the ball you get from a single sphere.

## 3. Never guess depth again

The single biggest failure mode when an agent models a face is placing details
by trial and error. Anchors replace the guess with a measurement:

```cozy
eyes = pair(head, spread=0.3 * head_size, height=head_z - 0.096 * head_size)

eye_l = ellipsoid(0.076 * eye_size, 0.032, 0.08 * eye_size) | color(eye) | mat("gloss_eye")
  | stick(head, eyes.left, sink=0.42)

glint_l = decal(eye_l, anchor(eye_l, "glint", dir=(0.44, -1, 0.5)), circle, 0.062 * eye_size, lift=0.004)
blush_l = anchor(head, "blush_l", dir=(0, 1, 0), from=(-0.238 * head_size, -0.8, head_z - 0.19 * head_size))
head = head | paint_spot(blush_l, 0.085 * head_size, blush, soft=0.62, strength=blush_amount)
```

- `pair()` casts two rays into the built head at `x = ±spread/2`, the given
  `height`, and returns the left/right surface anchors.
- `stick()` slides a part along the measured normal until `sink` (0–1) of its
  depth sits below the surface — `0.5` buries half the eye.
- `anchor(...)` + `decal(...)` place a glint on the *eye*, which itself moved in
  the same pass.
- `paint_spot(anchor, …)` puts the *centre* of a colour spot on the measured
  surface. A hand-guessed coordinate usually floats 4–5 cm off the face, which
  quietly halves the paint weight and leaves a smudge instead of a blush.
- `lift=` offsets along the normal (used by the mouth so the tube sits on the
  muzzle, not inside it).

Because the surface is measured, changing `head_size`, `ear_angle` or
`eye_size` re-seats every detail correctly instead of leaving the eyes floating.

## 4. Paint, don’t texture

```cozy
head = blend(skull, jaw, k=0.075 * head_size, res=72)
  | paint_region(ellipsoid(0.318 * head_size, 0.9, 0.124 * head_size, at=(0, -0.05, head_z - 0.258 * head_size)), cream, soft=0.045, facing=(0, -1, 0))
  | paint_spot(blush_l, 0.085 * head_size, blush, soft=0.62, strength=blush_amount)
  | bake_ao(strength=0.07, radius=0.1)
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

## 6. Check it against the sheet — with numbers

Eyeballing a render is how a model ends up “nearly” the reference. Measure it:

```bash
node packages/sculta-cozy/tools/preview.mjs build/cappy.glb build/front.png --view front --matte
node packages/sculta-cozy/tools/compare.mjs \
  packages/sculta-cozy/reference/cappy-front.png build/front.png \
  --overlay build/overlay.png --heat build/heat.png
```

- `--matte` renders a flat page and skips the contact shadow, so the PNG's
  silhouette is the model's silhouette. Without it the gradient background and
  the shadow swamp the mask.
- `compare` rescales the render to the reference's height and reports silhouette
  **IoU**, mean/p95 **CIEDE2000**, and a landmark table (eyes, inner ears, nose,
  blush, scarf, cream area, width profile at eleven heights) — all as fractions
  of the character, so a 130 px card and a 900 px render are comparable.
- `--overlay` paints the reference green, the model red and the overlap yellow;
  `--heat` maps ΔE. Read the overlay before touching numbers: it shows *which*
  part is wrong, not just how wrong.

The loop is: build → render → compare → change one thing → repeat. Two examples
of what the numbers caught on this character that the eye did not: the blush sat
4 % of the body height too high, and the ears were 12 % too wide while the belly
was 12 % too narrow — the head looked right, the body did not.

`tools/fit-light.mjs` does the same for shading: it hill climbs the preview's
light rig (ambient, key/fill/bounce weights, exposure, shadow warmth) against
mean ΔE with the geometry frozen, and prints the winning `--light` JSON, which
is what `DEFAULT_LIGHT` now holds.

## 7. Export

Studio has **Download .glb** (coloured, PBR, Y-up, one node per part) and
**Snapshot .png**. From the shell:

```bash
node packages/sculta-cozy/tools/build-model.mjs \
  packages/sculta-cozy/models/cappy.cozy build/cappy.glb
node packages/sculta-cozy/tools/preview.mjs build/cappy.glb build/cappy.png --view front
```

The GLB opens in any glTF viewer with colours intact — `tests/cozy.mjs` verifies
that with three.js's `GLTFLoader` on every run.

## 8. When something fails

Builds are transactional: a diagnostic means no bytes were produced.

| Code | Fix |
| --- | --- |
| `E_RANGE` | a size, `soft`, `sink` or `segs` is outside its range (the message names the value) |
| `E_ANCHOR_MISS` | the ray missed, or the anchor targets a part that was merged by `blend()` — anchor to the blend result instead |
| `E_BLEND_SPLIT` | the blend produced disconnected pieces: raise `k` or overlap the inputs more |
| `E_COLOR_LOST` | a painted part was consumed before export |
| `E_FLOATING` | a part touches neither `z = 0` nor its assembly |
| `E_BUDGET` | coarsen `segs`/`rings`, raise `res`, or add `even_mesh(0.02)` |

## 9. What is still kernel work

The fork design also asks for corner colours that survive *inside* the Rust
booleans, hollow `revolve` profiles and budget enforcement in the core. Those
changes live in `crates/` and need a Rust toolchain; this extension gets the
same results for the character workflow by measuring and post-processing the
exported GLB. See [`packages/sculta-cozy/README.md`](../../packages/sculta-cozy/README.md#deliberate-limits).
