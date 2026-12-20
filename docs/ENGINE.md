# RIM Animation Studio — Animation & Graphics Engine

Актуальное состояние: 2026-12-20. Документ описывает реализованные контракты и явно отделяет их от незавершённых возможностей.

## 1. Архитектура исполнения

- Browser editor: React + TypeScript, Canvas 2D compositor.
- Shared animation domain: `src/animation/` — camera, timeline, interpolation, scene evaluation, skeleton, skinning, mesh authoring and video export.
- Headless path: Node.js MCP renderer evaluates the same `.rimanim` document and emits SVG/PNG frames.
- Video path: sequential PNG rendering → authenticated Render Worker → FFmpeg MP4/H.264.
- Project format: JSON `.rimanim`, schema version 1. Skeleton, mesh, camera and pose tracks remain optional where required for legacy project compatibility.

## 2. Coordinate and time conventions

- Canvas origin is top-left; +X points right and +Y points down.
- Positive rotation is clockwise in Canvas coordinates.
- Timeline frames are one-based.
- Playback frame rate is a project setting; the current default is 24 FPS.
- Camera evaluation, scene evaluation and character pose evaluation are deterministic functions of project data and requested frame. UI playback speed must not be used as animation time.

## 3. Skeleton Engine

`src/animation/skeleton.ts` provides:
- Skeleton topology validation.
- Parent-first forward-kinematics evaluation.
- Per-joint rotation limits.
- Two-bone inverse kinematics.
- Shortest-path pose interpolation.
- Pose-keyframe evaluation.

### Input limits

| Input | Limit |
|---|---:|
| Bones per rig | 256 |
| Bone ID/name length | 128 characters |
| Pose rotations per evaluation | 256 |
| Pose key identifier length | 128 characters |

Validation rejects malformed bone records, duplicate IDs, invalid parent references, multiple roots, cycles, non-finite transforms and oversized rig/pose inputs. The bone-count ceiling is checked before recursive graph traversal.

## 4. Character skinning and mesh authoring

`src/animation/meshDeformation.ts` performs linear-blend skinning from bind-space vertex coordinates using per-bone influence weights. Character DNA proportions are applied to the rig during deformation; authoring coordinates remain in the original bind pose.

`src/animation/meshAuthoring.ts` owns immutable mesh edits, commit-time validation and topology QC. `MeshAuthoringPanel.tsx` provides the current interactive vertex/polygon authoring surface.

| Input | Limit |
|---|---:|
| Vertices | 20,000 |
| Polygons | 10,000 |
| References across polygons | 100,000 |
| Vertices in one polygon | 512 |
| Influences per vertex | 8 |
| Coordinate magnitude | 100,000 |
| Polygon stroke width | 64 |
| Mesh identifiers | 128 characters |

Invalid imported records are reported as domain errors. Mesh rendering uses Canvas save/restore boundaries. When a weighted mesh is rejected, procedural fallback is attempted only if rig, proportions, root position and pose inputs independently pass bounded structural checks; invalid project data must not crash preview or export.

## 5. Browser and headless rendering

- Browser rendering uses `drawSceneContent` and the Canvas 2D compositor.
- Headless rendering uses Node.js frame evaluation and software rasterization.
- Both paths consume the `.rimanim` scene model and evaluate transforms by frame.
- Pixel-Diff runs real Chromium Canvas rendering against Node PNG output and retains metrics and PNG evidence.

The current Pixel-Diff is a regression gate, not a claim of pixel identity. Rasterization, antialiasing and alpha differences remain measurable. See `PIXEL-DIFF.md` for fixture coverage and observed metrics.

## 6. Export pipeline

- Browser export currently supports WebM through MediaRecorder.
- Server-side export uses the separate Node.js render worker and FFmpeg for MP4/H.264.
- The server pipeline renders frames sequentially rather than holding a complete animation's raw frames in memory.
- Render jobs persist manifests and PNG frames, support recovery after process restart, retry and cancellation.

The CI container smoke test exercises a real 5-second 640×360, 24-FPS test cartoon. This is an integration fixture, not proof of 1080p performance or production capacity for 5–10 minute episodes.

## 7. Explicitly incomplete engine capabilities

The following are not yet complete and must not be described as finished:

- Professional multi-view Character Studio and facial rigging.
- Advanced Bezier path authoring/editing, masks, pressure/tilt-sensitive raster brush dynamics and raster-layer workflows. Basic frame-bounded RGBA raster cels, pixel patching, brush/erase and flood-fill operations are implemented.
- Dedicated browser/Node parity fixtures for imported PNG image objects are still missing; text objects are not part of the current project object schema.
- Complete scene sequencing and transition editor.
- Full-duration and broad multi-scene 1920×1080 mesh/character Pixel-Diff coverage; current native-resolution coverage samples three frames.
- Browser E2E on mobile touch/pointer workflows.
- Production activation of the distributed worker fleet and live authenticated cloud-sync acceptance. The Supabase-backed queue, lease/fencing logic and manual project-sync workflow exist, but the scheduled worker still requires server-side Actions secrets or a persistent worker host.
- Live third-party OAuth acceptance and signed-in-user end-to-end render acceptance. The Supabase remote MCP endpoint and Cloudflare OAuth gateway are deployed; deployment alone does not prove a real Grok OAuth session or a user-owned production MP4.

## 8. Change policy

Any change to coordinate conventions, project schema, skeleton limits, interpolation or renderer behavior must include:
1. A domain-level test.
2. A browser/headless regression test when rendering is affected.
3. Compatibility analysis for existing `.rimanim` files.
4. Updated metrics and documentation when Pixel-Diff baselines change.
5. Explicitly reported limitations; no broad tolerances to hide visual regressions.
## 9. Freehand path authoring

`src/animation/pathSmoothing.ts` converts pointer samples into deterministic, endpoint-preserving quadratic corner curves. It removes sub-pixel jitter, caps source samples at 4,096 before curve expansion, and returns an ordinary polyline so browser Canvas and headless renderers consume the same persisted geometry. Canvas pointer handling consumes coalesced pointer events where supported and applies the same smoothing to the live preview and committed path. This is vector freehand smoothing, not a pressure-sensitive raster brush engine; pressure/tilt capture, brush-tip dynamics, masks and raster layers remain incomplete.

## 10. Canvas geometry hit-testing

`src/animation/geometry.ts` mirrors the Canvas 2D object transform in reverse and then tests the rendered primitive rather than its axis-aligned bounds:
- Paths are tested against each visible polyline segment.
- Ellipses use their contour and fill region; corners of the enclosing rectangle are not selectable.
- Rectangles distinguish filled interiors from transparent interiors and visible outlines.
- Stroke width and editor pointer padding are included in the hit tolerance.
- Signed scale values are preserved during inverse transforms, including mirrored objects.
- Non-finite pointer, geometry and transform inputs fail closed.
- Character rig hit-testing uses `src/animation/rigGeometry.ts` to invert root-centred rotation and signed non-uniform scale; mirrored X/Y transforms are covered by numerical round-trip tests.

Core regression tests cover transparent and filled shapes, empty path bounds, stroke tolerance, rotation, non-uniform scaling, mirrored transforms and malformed pointer input. The hit-test geometry remains a pure domain helper so the same rules can be verified without a browser.


### Layered character animation evaluation

Character transforms and poses are evaluated from the base track, then enabled animation layers in serialized array order, then deterministic secondary motion. Override layers blend toward sampled values by weight. Additive layers apply weighted position/rotation/pose offsets and multiplicative scale. Empty layer channels do not contribute default bone values. Procedural motion is evaluated from the absolute frame and project FPS, never from accumulated render ticks; this keeps editor preview, Node frame rendering, remote rendering and semantic scene diff deterministic. Cubic Bézier easing is solved by X inversion with bounded Newton iterations and a bisection fallback.
