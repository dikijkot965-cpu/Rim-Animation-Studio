# Pixel-Diff — RIM Animation Studio

## Purpose

Compare the production browser Canvas compositor with the independent Node.js headless PNG renderer using the same versioned `.rimanim` fixture. The test is a regression detector; a passing threshold is not a claim of pixel identity.

## Execution

```bash
npm run test:browser
```

The test starts Vite and headless Chromium, loads `pixel-diff-harness.html`, renders the selected frames through the production Canvas compositor and scene evaluator, renders the same frames through `renderSceneFramePng`, decodes both RGBA PNGs, and compares every channel of every pixel.

CI installs Chromium and runs this test as part of `npm run test:all`.

## Current fixture coverage

`fixtures/pixel-diff-v1.rimanim` contains five scenes. Frames 1, 6 and 12 are rendered from each scene, for 15 vector/alpha regression comparisons:

- Mixed vector composition with rectangle, ellipse, open path, overlap, z-order, opacity and animated transforms.
- Isolated rectangle rendering.
- Isolated ellipse rendering.
- Isolated open-path rendering.
- Transparent background with partially transparent fills, strokes, objects and layers.

`fixtures/raster-cel-parity.rimanim` adds two native RGBA8 cel frames (1 and 2), including transparent pixels and partially transparent paint. The test verifies that the raster exposure appears only on its authored frame and that browser Canvas and the headless renderer remain within the established vector pixel-diff gates. This fixture adds two frames. The complete current suite contains 47 browser/Node frame comparisons across seven fixtures.

`fixtures/first-test-cartoon.rimanim` adds four regression frames (1, 24, 60 and 120) from a 640×360 scene with two procedural animated characters, pose keyframes, layer/character z-order and animated camera zoom. `fixtures/pixel-diff-1920x1080.rimanim` adds three native-resolution weighted-mesh/camera frames (1, 60 and 120) at 1920×1080. `fixtures/pixel-diff-character-mesh.rimanim` adds eleven weighted-mesh regression frames from the same scene composition, including per-bone skinning, multi-bone blended vertex weights, polygon layering, camera pan/zoom and animated camera rotation (0° → −12° → 18°). `fixtures/pixel-diff-animation-layers.rimanim` extends this coverage with additive transform and pose layers, cubic Bézier interpolation, breathing and overlap secondary motion. `fixtures/pixel-diff-character-mesh.rimanim` also exercises all eight supported mouth visemes at nine timeline positions, checking browser Canvas and Node headless mouth rendering; it is included in the browser Canvas versus Node PNG frame suite. This makes the browser/Node comparison exercise transformed polygon edges under a moving camera instead of only an unrotated mesh. The browser path now uses `evaluateSceneFrame`, `applyCameraTransform` and the production `drawSceneContent` compositor. The Node path uses `renderSceneFramePng`, including its software character rasterizer and camera pass. Both PNGs are retained for visual inspection.

The original vector fixture uses a small 160×120 canvas for fast deterministic CI. The separate 1920×1080 fixture exercises native-resolution Canvas/Node parity, but three frames do not substitute for full-duration 1080p performance, mobile acceptance or production-scale memory tests.

## Metrics

The JSON report includes:

- Maximum absolute channel error.
- Maximum error per RGBA channel.
- Mean absolute error over all RGBA channel samples.
- Mean absolute error per channel.
- Exact visible-difference count and percentage after comparing premultiplied RGB plus alpha (any visible channel delta greater than zero).
- Tolerant visible-difference count and percentage in the same space (any visible channel delta greater than two).
- Exact straight-RGBA differing-pixel count and percentage, retained as a diagnostic for hidden RGB values under transparency.
- Exact and tolerant alpha-difference counts, plus maximum alpha error.
- Maximum straight-RGB error and mean absolute straight-RGBA error as separate diagnostics.
- Bounding rectangle of tolerant differences.
- Per-frame and worst-case summary values.

The two-unit tolerance is used only for the tolerant visible-pixel count. Exact visible mismatches and exact straight-RGBA mismatches are both reported. RGB is compared in premultiplied-alpha space because straight RGB values at nearly transparent antialiased edges can differ by up to 255 while contributing almost no visible color. Alpha itself is always compared directly; hidden RGB diagnostics are never discarded.

For each tested frame, CI stores both the browser PNG and Node PNG alongside the JSON report. Vector, procedural-character/camera, weighted-mesh (including native 1920×1080), layered-animation and raster-cel metrics are all enforced by explicit regression assertions in `scripts/test-browser-render-parity.mjs`. This allows visual inspection instead of relying on aggregate metrics alone.

## Thresholds

Thresholds are explicit environment variables:

- `RIM_PIXEL_DIFF_MAX_PIXEL_PERCENT` — default 5.5.
- `RIM_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR` — default 0.5.
- `RIM_PIXEL_DIFF_MAX_CHANNEL_ERROR` — default 80 for vector fixtures, measured in premultiplied RGB plus straight alpha.
- `RIM_CHARACTER_PIXEL_DIFF_MAX_PIXEL_PERCENT` — default 5.5 for procedural character/camera frames.
- `RIM_CHARACTER_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR` — default 1.0 for procedural character/camera frames.
- `RIM_CHARACTER_PIXEL_DIFF_MAX_CHANNEL_ERROR` — default 180 for procedural character/camera frames.
- `RIM_MESH_PIXEL_DIFF_MAX_PIXEL_PERCENT` — default 4.0 for weighted-mesh frames.
- `RIM_MESH_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR` — default 0.70 for weighted-mesh frames.
- `RIM_MESH_PIXEL_DIFF_MAX_CHANNEL_ERROR` — default 180 for weighted-mesh frames.

The first measured opaque baseline was 12 frames, with worst tolerant differing-pixel percentage 5.2552%, worst mean channel error 0.4283 and worst single-channel error 76. The first transparent-alpha run exposed why raw straight-RGB maxima are not suitable as the visual gate: its raw RGB error reached 255 at near-transparent edges, while premultiplied RGB plus alpha had a maximum error of 62 in that fixture. The existing open-path fixture has a measured maximum visible-channel error of 76. The thresholds 5.5%/0.5/80 are now calibrated narrowly against those measured results. These are regression ceilings, not claims of pixel identity or final visual quality. Tighten them as the renderer improves; never increase a threshold merely to make CI green.

## Latest verified CI measurements (2026-12-20)\n\nThe historical uploaded report from the 2026-12-20 main-HEAD build/package workflow recorded 46 frame comparisons; the current suite has since grown to 47. Worst-case values by enforced category were:\n\n| Category | Tolerant differing pixels | Mean absolute channel error | Maximum channel error |\n|---|---:|---:|---:|\n| Vector/alpha | 5.2552% | 0.4283 | 76 |\n| Procedural character/camera | 5.3481% | 0.9728 | 179 |\n| Weighted mesh/camera | 3.9371% | 0.4716 | 146 |\n| Native 1920×1080 mesh/camera | 1.3221% | 0.1916 | 137 |\n| Layered animation | 3.7448% | 0.4488 | 116 |\n| Native raster cel | 0% | 0.0098 | 1 |\n\nThe mesh category is now a blocking regression gate, not characterization-only. Its 3.9371% worst-case result is close to the 4.0% ceiling; do not widen the threshold to accommodate future regressions. The native raster fixture has zero tolerant visible-pixel mismatches, while its maximum channel delta is one. These measurements describe this exact fixture set and CI environment, not all project content or full-duration performance.\n\n## Known limitations

- Vector and procedural-character/camera fixtures have separate regression ceilings. The character baseline was measured in CI run #283: worst tolerant differing-pixel percentage 5.3481%, mean channel error 0.9728 and maximum visible-channel error 179. Its initial ceilings are 5.5% / 1.0 / 180, narrowly above that measured baseline. These are provisional regression ceilings, not claims of renderer identity. The procedural character and weighted-mesh fixtures are independently threshold-gated. The weighted-mesh baseline was measured in CI run #288: worst tolerant differing-pixel percentage 3.8893%, mean channel error 0.6819 and maximum visible-channel error 179. Its initial ceilings are 4.0% / 0.70 / 180, narrowly above the measured baseline. These are regression ceilings, not claims of pixel identity.
- Text, JPEG/WebP image decoding, masks, filters, onion-skin overlays, selection/draft overlays and camera effects beyond the animated camera transform still need explicit fixture coverage. One native-size 16×16 RGBA PNG fixture now covers alpha compositing, embedded asset lookup and a mirrored negative-scale image transform.
- The current test uses Chromium Canvas 2D and the Node software rasterizer; antialiasing algorithms are not guaranteed to produce identical edge coverage.
- SSIM is not currently used. It may supplement pixel metrics for visual similarity but must not replace exact channel-level measurements.
- A passing test does not prove mobile browser parity or production-resolution performance.

## Acceptance rule

A rendering change is accepted only when the complete suite passes, the report is inspected, and any material change in per-frame metrics is explained. Keep the PNG evidence and update this document when fixtures or thresholds change.


### Rotated-camera mesh pass (CI run 304)

The Node camera pass now uses bilinear sampling in premultiplied-alpha space when the camera has a non-zero rotation. This removes the visible nearest-neighbour stair-stepping introduced by rotating an already-rasterized frame. The existing unrotated scale-only path retains its established sampling baseline so the procedural-character gate does not regress.

Measured on the rotated weighted-mesh fixture (640×360):

| Frame | Different pixels | Mean channel error | Maximum channel error |
|---:|---:|---:|---:|
| 1 | 1.4653% | 0.2375 | 107 |
| 24 | 3.3407% | 0.4354 | 108 |
| 60 | 3.1762% | 0.4014 | 113 |
| 120 | 3.8173% | 0.4682 | 111 |

The worst mesh frame is now below all existing gates (4.0% different pixels, 0.70 mean channel error, 180 maximum channel error). These values are regression ceilings, not pixel identity; browser and software rasterization still have measurable differences.


At the run #307 snapshot, the expanded 11-frame animation sample produced 30 browser/Node comparisons across the fixtures present at that time. The weighted-mesh gate summary was 3.9197% different pixels, 0.4693 mean channel error and 146 maximum channel error. The per-frame sample is:

| Frame | Different pixels | Mean channel error | Maximum channel error |
|---:|---:|---:|---:|
| 1 | 1.4653% | 0.2375 | 107 |
| 12 | 2.9609% | 0.3978 | 105 |
| 24 | 3.3407% | 0.4354 | 108 |
| 36 | 3.1667% | 0.4108 | 101 |
| 48 | 3.5048% | 0.4309 | 146 |
| 60 | 3.1762% | 0.4014 | 113 |
| 72 | 3.7921% | 0.4682 | 116 |
| 84 | 3.2283% | 0.3968 | 110 |
| 96 | 3.9197% | 0.4693 | 110 |
| 108 | 3.5161% | 0.4149 | 106 |
| 120 | 3.8173% | 0.4682 | 111 |


### Native 1920×1080 weighted-mesh/camera pass (CI run #359)

The dedicated 1920×1080 fixture is rendered by both the production browser Canvas path and the Node headless PNG renderer at frames 1, 60 and 120. The CI run produced the following measured results:

| Frame | Tolerant differing pixels | Exact differing pixels | Mean channel error | Maximum channel error | Alpha difference |
|---:|---:|---:|---:|---:|---:|
| 1 | 0.4869% | 0.9880% | 0.0822 | 137 | 0 |
| 60 | 1.1904% | 1.9187% | 0.1800 | 134 | 0 |
| 120 | 1.3201% | 1.9472% | 0.1913 | 134 | 0 |

The fixture uses 1920×1080 output dimensions and weighted character mesh geometry. The maximum channel error is still measurable even though the differing-pixel percentage and mean error are low. This is evidence of bounded cross-renderer divergence for these three frames, not proof of exact rendering identity or full-episode 1080p performance.

The current harness executes 47 browser/Node frame comparisons across seven fixtures: 15 vector/alpha, 1 imported RGBA PNG/mirrored-image, 4 standard procedural-character, 3 native 1920×1080 character/weighted-mesh, 11 animated weighted-mesh/camera, 11 layered-animation/Bézier/secondary-motion, and 2 native raster-cel frames. The three high-resolution comparisons are included in both the character and mesh category summaries, so those category counts intentionally overlap and must not be summed. CI retains the per-frame browser and Node PNG evidence and the JSON metrics report.


### Imported RGBA PNG and mirrored-image pass (CI run #1666)

The dedicated 160×120 fixture contains one 16×16 RGBA PNG asset with partial alpha, object opacity 0.85, layer opacity 0.72 and a negative X scale. The fixture contains no unrelated vector objects. Browser Canvas and Node software rasterizer produced:

| Metric | Measured | Blocking limit |
|---|---:|---:|
| Tolerant differing pixels | 0% | ≤0.1% |
| Exact differing pixels | 0.8958% | ≤1.0% |
| Mean absolute channel error | 0.0027 | ≤0.01 |
| Maximum channel error | 1 | ≤2 |
| Alpha differing pixels | 0% | exactly 0% |

The exact-pixel metric counts one-channel rounding deltas; no pixel exceeded the tolerant channel-delta threshold. The image regression gate now checks both tolerant and exact alpha mismatch percentages, each of which must be zero; this prevents a small (≤2) alpha-channel drift from passing unnoticed. The dedicated image gate is intentionally much stricter than the general vector/character gates. The fixture also proves that the browser harness loads embedded PNG assets rather than silently rendering an empty image map.
