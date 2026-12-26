# sculta-cozy — stylized characters for Sculta

An **extension layer** that turns Sculta into a tool for building soft, cozy
characters and game props like the Tinywild / “Cappy’s Little Forever” sheets:
rounded ears, SDF-fused muzzles, anchored facial details and per-corner colours
that survive into a game-ready GLB.

Everything here is dependency-free ESM and runs in Node, in a Web Worker and in
the browser. Geometry is always built by the **real Sculta kernel** — this layer
compiles a friendly dialect down to plain `Sculta-Pipe`, measures the result,
paints it, and writes the colours back into the GLB.

![Cappy built with sculta-cozy](../../assets/sculta-cozy-cappy.png)

```bash
# 1. build a model to a coloured GLB
node packages/sculta-cozy/tools/build-model.mjs \
  packages/sculta-cozy/models/cappy.cozy build/cappy.glb

# 2. look at it without a GPU (software rasteriser → PNG)
node packages/sculta-cozy/tools/preview.mjs build/cappy.glb build/cappy.png --view three_quarter

# 3. measure it against the approved sheet (silhouette IoU, CIEDE2000, landmarks)
node packages/sculta-cozy/tools/compare.mjs \
  packages/sculta-cozy/reference/cappy-front.png build/cappy-front.png \
  --overlay build/overlay.png --heat build/heat.png

# 4. or open the interactive workshop
cd workshop && npm install && npm run dev
```

## What it adds

| Area | Cozy syntax | Lowered to |
| --- | --- | --- |
| Soft primitives | `ellipsoid`, `capsule`, `rbox`, `ear`, `leaf`, `petals`, `rock` | `sphere`+`scale`, `tube`+`smooth_add`, `box`+`bevel`, `radial`, `deform` |
| Shape ops | `blend(a, b, k=, res=)`, `squash`, `flatten_below`, `puff`, `even_mesh` | `smooth_add(other, r, voxel_size)`, `scale`, `bisect`, `remesh` |
| Anchors | `anchor(part, "name", dir=, from=, shift=, lift=)`, `pair(part, spread=, height=)`, `stick(target, anchor, sink=)`, `decal(target, anchor, shape, size, lift=, thick=)` | ray casts on the built mesh, resolved into `move()` |
| Paint | `color`, `paint_spot`, `paint_region`, `paint_grad`, `paint_noise`, `bake_ao` | per-corner evaluation → glTF `COLOR_0` (linear) |
| Materials | `mat("plush"\|"wood"\|"clay"\|"gloss_eye"\|"water")` | PBR `roughness`/`metallic` per part |
| Measurement | `tools/compare.mjs` (silhouette IoU, CIEDE2000 mean/p95, landmark table, width profile, overlay + heat map), `tools/fit-light.mjs` (fits the preview's shading rig to the sheet) | both operate on rendered PNGs, no GPU, no browser |
| Style | `style("tinywild")` + palette names (`orange`, `cream`, `pink`, `leaf`, `sky`, `wood`, `brown`, …) | sRGB palette sampled from the approved sheet |
| Diagnostics | `E_RANGE`, `E_ANCHOR_MISS`, `E_BLEND_SPLIT`, `E_COLOR_LOST`, `E_FLOATING`, `E_BUDGET` | thrown before any bytes are produced |

Scalar assignments at the top of a script are **parameters**: pass
`{ params: { head_size: 1.05 } }` to override them without editing the source.
That is how the workshop's sliders and expression presets drive the model.

## Pipeline

```text
cozy source ──parse──▶ AST ──lower(pass A)──▶ Sculta-Pipe ──▶ WASM kernel ──▶ GLB
                        │                                            │
                        │                    ray casts, extent math ◀┘
                        └──lower(pass B: resolved anchors)──▶ kernel ──▶ GLB
                                                                        │
                                        paint stacks ──▶ linear COLOR_0 ─┘
```

Two lowering passes are what make `anchor`/`stick`/`pair` trustworthy: the first
builds the surfaces, the second places details on **measured** geometry instead
of guessed coordinates. Details that only exist after pass B (eyes, glints,
nose, mouth, ear insets) are exactly the ones agents normally get wrong.

Colour is written per vertex as linear RGB `COLOR_0` with one PBR material per
part, so any glTF consumer (three.js, Blender, PlayCanvas, Unity) reads it
without custom shaders.

## Example

```cozy
style("tinywild")

head_size = 1.0
head_z = 0.775
eyes = pair(head, spread=0.3 * head_size, height=head_z - 0.096 * head_size)

head = blend(skull, jaw, k=0.075 * head_size, res=72)
  | paint_region(ellipsoid(0.318 * head_size, 0.9, 0.124 * head_size, at=(0, -0.05, head_z - 0.258 * head_size)), cream, soft=0.045, facing=(0, -1, 0))
  | paint_spot(blush_l, 0.085 * head_size, blush, soft=0.62, strength=blush_amount)
  | bake_ao(strength=0.07, radius=0.1)

eye_l = ellipsoid(0.076 * eye_size, 0.032, 0.08 * eye_size, segs=24, rings=16)
  | color(eye)
  | paint_spot(anchor(eye_l, "iris", dir=(0, -1, -0.5)), 0.066 * eye_size, caramel, soft=0.45, strength=1)
  | mat("gloss_eye")
  | stick(head, eyes.left, sink=0.42)

nose_at = anchor(head, "nose", dir=(0, -1, -0.40))
nose = ellipsoid(0.05, 0.03, 0.019) | color(pink) | stick(head, nose_at, sink=0.5)
```

The full character is [`models/cappy.cozy`](models/cappy.cozy).

## Matching the sheet

Visual fidelity is measured, not eyeballed. Every change to `models/cappy.cozy`
is checked with the same three commands:

```bash
node packages/sculta-cozy/tools/build-model.mjs packages/sculta-cozy/models/cappy.cozy build/cappy.glb
node packages/sculta-cozy/tools/preview.mjs build/cappy.glb build/front.png --view front --matte
node packages/sculta-cozy/tools/compare.mjs packages/sculta-cozy/reference/cappy-front.png build/front.png
```

`--matte` renders a flat page colour and drops the contact shadow, so the
silhouette in the PNG *is* the model's silhouette; comparing against the
gradient background scores nothing. `reference/cappy-front.png` is the approved
front card from the sheet, cropped and upscaled 4× with Lanczos.

![reference card and the front-view render side by side](../../assets/sculta-cozy-cappy-vs-sheet.png)

Current state of the male Cappy (`models/cappy.cozy`, front view):

| Measure | Reference | Model |
| --- | --- | --- |
| silhouette IoU | — | **0.893** |
| ΔE2000 mean / p95 | — | 14.3 / 49.8 |
| aspect (w/h) | 0.810 | 0.788 |
| eye width / height / centre-y | 0.176 / 0.159 / 0.392 | 0.180 / 0.153 / 0.392 |
| eye gap | 0.189 | 0.196 |
| inner-ear diameter | 0.146 | 0.128 |
| scarf top / width | 0.593 / 0.514 | 0.588 / 0.528 |
| width at 10/50/90 % height | 0.88 / 0.94 / 0.63 | 0.88 / 0.97 / 0.65 |

The IoU clears the fork spec's 0.80 character gate. Mean ΔE stays *above* the
≤ 12 gate: the sheet is an airbrushed render with soft fur gradients, and the
low-poly build reproduces its shape and palette but not its shading falloff.
`tools/fit-light.mjs` optimises the preview's light rig against the sheet
(`ΔE 16.7 → 14.1` on its own, before the palette/paint rounds) and is what `DEFAULT_LIGHT` in `preview.mjs` now
holds.

## Diagnostics

| Code | Meaning |
| --- | --- |
| `E_RANGE` | a parameter is outside its allowed range (reported with line, part, value) |
| `E_ANCHOR_MISS` | an anchor ray hit nothing, or targets a merged/consumed part |
| `E_BLEND_SPLIT` | a `blend()` produced disconnected pieces |
| `E_COLOR_LOST` | a painted part never reached the exported scene |
| `E_FLOATING` | a part touches neither `z = 0` nor its assembly |
| `E_BUDGET` | the triangle ceiling for the asset class was exceeded (2 000 prop / 8 000 structure / 20 000 character) |

A failing build returns no bytes: the error is thrown before the GLB is handed
out, matching the fork design's “a failed script changes nothing”.

## Deliberate limits

- **Kernel-side work is not in this layer.** Corner colours that survive every
  boolean *inside* Rust, hollow `revolve` profiles, and budget enforcement in
  the core still belong in `crates/`. This extension proves the behaviour by
  post-processing the exported GLB, which is why it needs no rebuild of
  `sculta.wasm`.
- Colour is per **vertex** (not per face corner): the paint operators are all
  smooth, so the visible result matches the per-corner spec for these models.
- `squash()` applies a centred non-uniform scale rather than a lattice FDE.
- Measurement lives in `tools/compare.mjs`, not in the `sculta` CLI, and there
  is no eight-view turntable contact sheet yet (`preview.mjs` renders one view
  per run).

## Tests

```bash
node tests/cozy.mjs        # build, determinism, COLOR_0, anchors, E_* codes, three.js parse
node tests/cozy-worker.mjs # the workshop's worker path, including wasm loading + error surfacing
```

`tests/cozy.mjs` also parses the exported GLB with three.js's `GLTFLoader` when
`workshop/node_modules` is installed, so “it will load in a web viewer” is
verified rather than assumed.

## License

GPL-3.0-or-later, matching Sculta. Palette values are sampled from the supplied
character sheet and shipped with the style.
