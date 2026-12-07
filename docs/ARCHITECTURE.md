# Architecture decisions — RIM Animation Studio

Актуальный срез: 2026-12-07. Этот документ описывает архитектуру, а не обещает готовность RIM Animation Studio 1.0.

## Product boundary

RIM Animation Studio is a standalone repository and deployable product. It must not share runtime code or release pipelines with the RIM messenger.

## Current stack

- React 18 + TypeScript 5.7 + Vite 5: editor UI and application shell.
- Canvas 2D: drawing, rig overlays, browser preview and production compositor.
- SVG/vector data: paths and weighted character mesh geometry.
- MediaRecorder + canvas.captureStream: browser WebM export.
- Node.js MCP/headless renderer: project inspection, AI Director scene plans, SVG frame output and PNG frame rendering.
- Node.js + FFmpeg Render Worker: authenticated durable PNG-sequence encoding to MP4/H.264.
- IndexedDB via idb: browser-local project documents and binary assets.
- Zod: runtime validation for imported and saved `.rimanim` project documents.
- JSON `.rimanim`, schemaVersion 1: optional skeleton, mesh and animation fields preserve compatibility with older project documents.

## Bounded contexts

- `core`: project types, schema validation, pure project mutations and undo/redo history.
- `animation`: transform interpolation, easing, timeline frame mapping, scene evaluation, skeleton FK/IK, pose interpolation, weighted mesh deformation and frame export.
- `editor`: React application shell, CanvasStage, TimelinePanel and MeshAuthoringPanel.
- `storage`: IndexedDB projects/assets, import/export, quota inspection and browser-persistence request.
- `services/mcp-server`: separate Node.js process with stdio and stateless Streamable HTTP transports; project/revision tools, AI Director scene-plan validation, SVG/PNG/MP4 render tools and queue controls.
- `services/render-worker`: independent authenticated HTTP service for bounded PNG uploads, durable job metadata, recovery, retry and FFmpeg encoding.
- `cloud-storage`: not implemented; future private object storage adapter with signed URLs, checksums and lifecycle management.

## Core invariants

1. Character identity data is separate from scene instances.
2. Scene objects belong to explicit layers and stable compositor order.
3. Project format has a schema version and explicit migration path for incompatible changes.
4. Editing one object/frame must not rewrite unrelated scene data.
5. Locked layers cannot be modified by drawing or transform operations.
6. Character DNA content cannot be changed through domain mutations while locked; unlocking is a separate operation.
7. Keyframes are one-based, unique per track and bounded by scene duration.
8. Skeletons have unique bounded bone IDs, exactly one root, valid parent references and no cycles; validation is capped at 256 bones before graph traversal.
9. Pose evaluation accepts at most 256 finite rotations with bounded bone identifiers; malformed imported rig/pose data is rejected before recursive or map-based evaluation.
10. A weighted mesh requires a valid skeleton and references existing bones/vertices.
11. Browser-local persistence must never be described as cloud backup.
12. MCP writes use optimistic concurrency and preserve an immutable pre-write revision.

## Deterministic animation and rendering

The project has shared scene-evaluation/compositing primitives and a Node.js headless renderer. MCP can evaluate a project frame and render PNG output without requiring the browser editor. The headless renderer includes procedural Character DNA rigs and weighted mesh skinning.

This does **not** establish complete visual parity. The Chromium Pixel-Diff suite currently compares the production browser Canvas compositor with the Node renderer on canonical vector fixtures (including transforms, overlap, z-order, opacity and transparent-alpha coverage). Character mesh parity, image/text rendering parity, onion-skin overlays, all editor overlays and full-resolution production scenes remain separate test milestones. See [PIXEL-DIFF.md](PIXEL-DIFF.md).

## Storage boundary

Projects and binary assets currently live in the current browser profile's IndexedDB. They are not automatically synchronized to another device and may be lost if site data is cleared. Persistent-storage requests are browser-controlled and are not a backup. Important projects and assets must be exported separately.

A future cloud adapter must use private buckets, short-lived signed URLs, per-user/project authorization, content hashes, resumable uploads, explicit retention/deletion and a restore path. Never expose service credentials in the browser.

## Render boundary

The MCP/headless process reads a validated `.rimanim` project and renders frames sequentially. It sends one PNG at a time to the separate Render Worker; the worker persists frames and job metadata, then invokes FFmpeg with a fixed argument vector (no shell interpolation). The worker includes bearer authentication, exact-origin CORS, upload/job quotas, retention, cancellation/timeout controls and per-job mutation serialization.

The worker reconciles durable manifests and stored PNG files after restart. An interrupted FFmpeg process is not resumed from its internal encoder state: MP4 is regenerated from the retained PNG sequence. The current file-backed queue is intended for one worker with persistent disk, not a distributed multi-replica scheduler.

## Known maintainability and deployment risks

- `src/App.tsx` remains a large orchestration component. New domain logic belongs in focused modules.
- Browser E2E coverage on real mobile browsers and pointer devices remains incomplete.
- Character mesh and rig rendering do not yet have comprehensive cross-renderer visual fixtures.
- Pixel-Diff has measured renderer differences; its current thresholds are regression guards, not proof of pixel identity. Preserve per-frame PNGs and metrics for diagnosis.
- IndexedDB is local to the browser profile; there is no cloud project sync.
- MCP and Render Worker containers have CI smoke coverage, but no externally deployed endpoint or ChatGPT-account connection is implied by those tests.
- The v1 project schema has accumulated optional fields. Keep legacy compatibility and add explicit migrations before incompatible changes.

## Engineering rules

- Do not implement heavy video rendering in Cloudflare Workers.
- Do not place API keys or worker secrets in client bundles or Git.
- Do not add fake controls or claim incomplete functionality.
- Keep changes in feature branches, add tests with domain changes, inspect the PR diff and merge only after CI succeeds.
- Do not claim preview/export parity until the relevant fixtures pass with documented metrics.


## Timeline scaling

The multi-track Timeline keeps the full logical track list derived from scene objects, character transforms, character poses and camera keys, but only mounts the visible fixed-height row window plus eight rows of overscan on each side. The virtual window is computed by `getTimelineVirtualWindow` in `src/animation/timeline.ts`; spacer elements preserve the full scroll height. Track descriptors are memoized against the scene object, so normal playhead updates do not rebuild thousands of descriptors; only visible rows create interaction callbacks. Keyframe editing callbacks remain attached to the same logical track IDs, so virtualization does not alter project data or key identity. The regression suite covers large-scene evaluation and virtual-window boundaries independently.


## Character rig and pose validation boundary

`validateSkeleton` is the shared domain gate used by FK, IK, weighted-mesh deformation and character rendering. It rejects malformed records without dereferencing null/non-object entries and applies the 256-bone ceiling before recursive cycle detection or parent-first evaluation. Bone identifiers and names are bounded to 128 characters. `evaluateSkeleton` validates root coordinates and accepts at most 256 finite pose rotations, each keyed by a bounded bone identifier. Renderer fallback is permitted only when the rig, root position, proportions and pose are independently safe; a rejected mesh must never cause the same malformed rig to crash the fallback path.

These are input/resource-safety limits, not target scene-size limits. They should be changed only with corresponding complexity analysis, regression tests and updated documentation.

## Character mesh commit boundary

All editor mesh mutations pass through `commitCharacterMeshEdit` before the new mesh is persisted. This boundary independently enforces Character Lock, validates the skeleton, bounds vertex/polygon/reference counts and coordinate magnitudes, and rejects structural mesh errors. Non-fatal topology warnings remain available during authoring so an artist can repair an unfinished contour. UI disabled states are not treated as the only integrity control.
