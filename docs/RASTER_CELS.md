# Native Raster Cels

## Data model

A layer may contain an optional `rasterCels` array. Each entry is one independent, full-canvas frame:

- `id`: stable cel identity.
- `frame`: one-based scene frame; a layer may have at most one cel per frame.
- `width` / `height`: must exactly match project canvas dimensions.
- `format`: `rgba8`.
- `data`: canonical base64 of row-major, straight-alpha RGBA8 bytes.

Projects created before raster cels remain valid: the property is optional and schema version 1 is unchanged. Cels are frame-bounded and are never inferred from vector keyframes or procedural rigs.

The current safety ceiling is 2,097,152 pixels (8 MiB decoded RGBA) per cel, with 3,840 × 2,160 as the absolute canvas dimension ceiling. Project storage remains subject to the MCP 64 MiB project-file limit. RGBA data is currently stored uncompressed in the .rimanim JSON; large productions should use an external/tiled asset store before accumulating many full-resolution exposures.

## MCP authoring tools

All mutations require the current `expectedSha256` returned by `studio_read_project`. Project writes are serialized and stale hashes are rejected.

- `studio_create_raster_cel`: create a transparent cel or supply an initial canonical RGBA base64 payload.
- `studio_read_raster_cel`: retrieve exact cel bytes and metadata.
- `studio_patch_raster_cel`: replace a bounded rectangle using row-major RGBA8 bytes.
- `studio_brush_raster_cel`: paint a continuous stroke; `mode: "erase"` clears alpha.
- `studio_fill_raster_cel`: four-connected flood fill with optional per-channel tolerance.
- `studio_delete_raster_cel`: delete one cel from an unlocked layer.

Coordinates for brush and fill operations are cel-local pixel coordinates. Colors are four integer channels in RGBA order. Brush size is 1–512 pixels; stroke input is limited to 4,096 points. Fill and brush operations have explicit work budgets.

## Rendering and visual feedback

Raster cels are composited at their exact frame, below vector objects in the same layer. Layer opacity and z-order are respected. The editor displays current-frame cels and tinted onion-skin exposures. The headless PNG renderer uses the same source-over RGBA semantics and applies the scene camera after composition.

- `studio_render_frame_readback` renders one frame and returns a native MCP `image/png` content item plus RGBA readback bytes and SHA-256 hashes.
- `studio_pixel_diff` compares two RGBA buffers and reports mismatch count/ratio, maximum channel delta, overall MAE, and per-channel MAE.
- `scripts/test-browser-render-parity.mjs` includes a raster-cel fixture and checks browser Canvas output against the headless renderer under the existing pixel-diff gates.
- `npm run test:raster` covers cel storage, pixel patching, brush/erase, flood fill, compositing, frame exposure, MCP lifecycle and image readback.

## Compatibility and safeguards

- No legacy vector object or character DNA is rewritten when a cel is created.
- Locked layers reject raster mutations.
- Duplicate cel IDs/frames, out-of-range frames, partial-canvas dimensions, malformed base64 and incorrect byte lengths fail validation.
- Writes use the project's atomic snapshot + SHA-256 concurrency path.
