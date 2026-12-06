# Architecture decisions — RIM Animation Studio

Актуальный срез: 2026-12-06. Подробная матрица реализованных функций и незакрытых задач: [STATUS_0.8.3_RU.md](STATUS_0.8.3_RU.md).

## Product boundary
RIM Animation Studio is a standalone repository and deployable product. It must not share runtime code or release pipelines with the RIM messenger.

## Current stack
- React 18 + TypeScript 5.7 + Vite 5: editor UI and application shell.
- Canvas 2D: drawing, rig overlays, deterministic frame drawing and browser preview.
- SVG-like vector data: paths and weighted character mesh geometry.
- MediaRecorder + canvas.captureStream: browser WebM export.
- Node.js + FFmpeg render worker: authenticated PNG-sequence encoding to MP4/H.264; it does not yet load and render .rimanim projects.
- IndexedDB via idb: browser-local project documents and binary assets.
- Zod: runtime validation for imported and saved .rimanim project documents.
- JSON .rimanim, schemaVersion 1: optional skeleton, mesh and animation fields preserve compatibility with older project documents.

## Bounded contexts (current and target)
- `core`: project types, schema validation, pure project mutations and undo/redo history.
- `animation`: transform interpolation, easing, timeline frame mapping, skeleton FK/IK, pose interpolation, weighted mesh deformation and frame export.
- `editor`: React application shell, CanvasStage, TimelinePanel and MeshAuthoringPanel.
- `storage`: IndexedDB projects/assets, import/export, quota inspection and browser-persistence request.
- `render-worker`: independent authenticated HTTP service for bounded PNG uploads and FFmpeg encoding.
- `mcp` / `ai-director`: not yet implemented; planned as separate processes/packages.
- `cloud-storage`: not yet implemented; future private object storage adapter with signed URLs, checksums and lifecycle management.

## Core invariants
1. Character identity data is separate from scene instances.
2. Scene objects belong to explicit layers.
3. Project format has a schema version and explicit migration path for incompatible changes.
4. Editing one object/frame must not rewrite unrelated scene data.
5. Locked layers cannot be modified by drawing or transform operations.
6. Character DNA content cannot be changed through domain mutations while locked; unlocking is a separate operation.
7. Keyframes are one-based, unique per track and bounded by scene duration.
8. Skeletons have unique bone IDs, exactly one root, valid parent references and no cycles.
9. A weighted mesh requires a valid skeleton and references existing bones/vertices.
10. Browser-local persistence must never be described as cloud backup.

## Deterministic animation
The long-term target is one deterministic scene evaluator shared by editor preview, frame inspection and offline rendering. Current code has shared animation primitives and a Canvas frame renderer, but the full project-aware offline evaluator is not yet complete. Do not claim preview/export parity until it is tested with the same fixtures.

## Storage boundary
Projects and binary assets currently live in the current browser profile's IndexedDB. They are not automatically synchronized to another device and may be lost if site data is cleared. Persistent-storage requests are browser-controlled and are not a backup. Important projects and assets must be exported separately.

A future cloud adapter must use private buckets, short-lived signed URLs, per-user/project authorization, content hashes, resumable uploads, explicit retention/deletion and a restore path. Never expose service credentials in the browser.

## Render boundary
The standalone worker validates bounded render profiles, authenticates requests with a bearer token, accepts ordered PNG frames, persists job metadata and invokes FFmpeg with a fixed argument vector (no shell interpolation). It includes upload/job quotas, retention, cancellation/timeout controls and per-job mutation serialization. It currently encodes frame sequences only; it does not parse project JSON, evaluate animation or render characters.

## Known maintainability risks
- `src/App.tsx` remains a large orchestration component. New domain logic belongs in focused modules.
- The browser app has domain and worker tests but lacks comprehensive browser E2E and visual regression coverage.
- The v1 project schema has accumulated optional fields. Keep legacy compatibility and add explicit migrations before incompatible changes.
- Timeline drag behavior needs browser verification on mouse, pen and touch devices.

## Engineering rules
- Do not implement heavy video rendering in Cloudflare Workers.
- Do not place API keys or worker secrets in client bundles or Git.
- Do not add fake controls or claim incomplete functionality.
- Keep changes in feature branches, add tests with domain changes, inspect the PR diff and merge only after CI succeeds.
- Treat `docs/STATUS_0.8.3_RU.md` as the current implementation inventory; older handoff documents are historical snapshots.
