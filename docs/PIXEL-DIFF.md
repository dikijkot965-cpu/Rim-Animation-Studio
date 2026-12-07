# Pixel-Diff — RIM Animation Studio

## Purpose

Compare the production browser Canvas compositor with the independent Node.js headless PNG renderer using the same versioned `.rimanim` fixture. The test is a regression detector; a passing threshold is not a claim of pixel identity.

## Execution

```bash
npm run test:browser
```

The test starts Vite and headless Chromium, loads `pixel-diff-harness.html`, renders the selected frames through `CanvasStage.drawSceneContent`, renders the same frames through `renderSceneFramePng`, decodes both RGBA PNGs, and compares every channel of every pixel.

CI installs Chromium and runs this test as part of `npm run test:all`.

## Current fixture coverage

`fixtures/pixel-diff-v1.rimanim` contains five scenes. Frames 1, 6 and 12 are rendered from each scene, for 15 frame comparisons:

- Mixed vector composition with rectangle, ellipse, open path, overlap, z-order, opacity and animated transforms.
- Isolated rectangle rendering.
- Isolated ellipse rendering.
- Isolated open-path rendering.
- Transparent background with partially transparent fills, strokes, objects and layers.

The fixture uses a small 160×120 canvas for fast deterministic CI. It is not a substitute for 1920×1080 performance or visual acceptance tests.

## Metrics

The JSON report includes:

- Maximum absolute channel error.
- Maximum error per RGBA channel.
- Mean absolute error over all RGBA channel samples.
- Mean absolute error per channel.
- Exact differing-pixel count and percentage (any channel delta greater than zero).
- Tolerant differing-pixel count and percentage (any channel delta greater than two).
- Exact and tolerant alpha-difference counts.
- Bounding rectangle of tolerant differences.
- Per-frame and worst-case summary values.

The two-unit tolerance is used only for the tolerant pixel-count metric. Exact mismatch counts are also reported; no pixel differences are silently discarded from the report.

For each tested frame, CI stores both the browser PNG and Node PNG alongside the JSON report. This allows visual inspection instead of relying on aggregate metrics alone.

## Thresholds

Thresholds are explicit environment variables:

- `RIM_PIXEL_DIFF_MAX_PIXEL_PERCENT` — default 10.
- `RIM_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR` — default 1.
- `RIM_PIXEL_DIFF_MAX_CHANNEL_ERROR` — default 100.

The first measured baseline before transparent-alpha coverage was 12 frames, worst tolerant differing-pixel percentage 5.2552%, worst mean channel error 0.4283 and worst single-channel error 76. These figures describe that run only; they are not universal renderer guarantees. The 10%/1/100 limits are temporary regression ceilings, not an acceptable final-quality target. They must be tightened after expanded fixtures are measured and known rasterization differences are corrected. Never increase a threshold merely to make CI green.

## Known limitations

- Current fixtures cover vector primitives and alpha compositing, not the complete character rig/weighted-mesh path.
- Text, imported images, masks, filters, onion-skin overlays, selection/draft overlays and camera effects need explicit fixture coverage when those rendering paths are supported.
- The current test uses Chromium Canvas 2D and the Node software rasterizer; antialiasing algorithms are not guaranteed to produce identical edge coverage.
- SSIM is not currently used. It may supplement pixel metrics for visual similarity but must not replace exact channel-level measurements.
- A passing test does not prove mobile browser parity or production-resolution performance.

## Acceptance rule

A rendering change is accepted only when the complete suite passes, the report is inspected, and any material change in per-frame metrics is explained. Keep the PNG evidence and update this document when fixtures or thresholds change.
