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

# 3. or open the interactive workshop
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
eyes = pair(head, spread=0.37 * head_size, height=head_z - 0.07 * head_size)

head = blend(skull, jaw, k=0.075 * head_size, res=72)
  | paint_region(ellipsoid(0.062, 0.19, 0.175, at=(0, -0.245, head_z + 0.015)), cream, soft=0.03)
  | paint_spot((-0.235, -0.245, head_z - 0.105), 0.105, pink, soft=0.95, strength=0.6)
  | bake_ao(strength=0.18, radius=0.1)

eye_l = ellipsoid(0.097, 0.034, 0.097, segs=24, rings=16)
  | color(eye) | mat("gloss_eye")
  | stick(head, eyes.left, sink=0.42)

nose_at = anchor(head, "nose", dir=(0, -1, -0.40))
nose = ellipsoid(0.032, 0.026, 0.022) | color(pink) | stick(head, nose_at, sink=0.35)
```

The full character is [`models/cappy.cozy`](models/cappy.cozy).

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
- `sculta compare` (silhouette IoU / ΔE2000) and eight-view turntable PNGs are
  not implemented.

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
