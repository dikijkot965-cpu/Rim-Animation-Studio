# Architecture decisions

## Product boundary
RIM Animation Studio is a standalone repository and deployable product. It must not share runtime code or release pipelines with the RIM messenger.

## Current stack (0.6.2)
- React 18 + TypeScript 5 + Vite 5: editor UI and application shell; dependency versions are pinned for repeatable installs.
- Canvas 2D: deterministic preview, initial drawing tools and a shared scene-frame renderer.
- MediaRecorder + canvas.captureStream: browser-side scene-to-WebM export at project resolution/FPS; MP4/H.264 remains a server-renderer responsibility.
- IndexedDB (`idb`): browser-local project and binary asset persistence with debounced project autosave; database schema v2 adds an `assets` object store.
- Browser Storage API: quota estimates and optional persistent-storage request; persistence remains browser-controlled and is not a backup or cloud sync.
- Zod: runtime validation for imported and saved `.rimanim` project documents.
- JSON `.rimanim`: versioned project interchange format; current schema v1 supports optional per-object transform keyframes and optional easing modes (`linear`, `ease-in`, `ease-out`, `ease-in-out`).
- Node.js MCP service: planned as a separate process; MCP is an orchestration interface, not a renderer.
- Node.js + FFmpeg render worker MVP: accepts validated PNG frame sequences and encodes MP4/H.264; it does not yet load .rimanim projects or render character rigs.

## Core invariants
1. Character identity data is separate from scene instances.
2. Scene objects belong to explicit layers.
3. Project format has a schema version and migration path.
4. Editing one object/frame must not rewrite unrelated scene data.
5. Long-running render jobs must be resumable and idempotent.
6. No feature is marked complete until automated tests exercise it.
7. A keyframe at a later frame must preserve a baseline pose at frame 1.
8. Locked layers cannot be modified by drawing or transform operations.

## Service boundaries
- `editor`: UI, drawing interactions, selection, timeline and history.
- `core`: project/scene/character domain types and validation.
- `animation`: deterministic transform interpolation, parent-first skeletal forward kinematics, two-bone inverse kinematics, and sparse pose-keyframe evaluation.
- `storage`: IndexedDB persistence, binary asset library, quota inspection, project import/export and explicit downloads.
- `cloud-storage`: planned authenticated object storage adapter (R2-compatible) with signed uploads/downloads, checksums and lifecycle policy.
- `mcp`: authenticated command interface (planned separate package).
- `renderer`: deterministic scene-to-frame rendering and WebM recording are implemented in-browser; a separate FFmpeg worker MVP encodes uploaded frame sequences to MP4. Project-aware server rendering, durable distributed queueing and resumable cloud-asset jobs remain future work.

## Asset storage boundary

The current asset library stores original file Blobs in the browser's IndexedDB, separate from `.rimanim` JSON. Character DNA records store references to asset IDs, not embedded binary data. Assets are device/browser-profile local, are not synchronized to another phone or browser, and are not guaranteed to survive site-data clearing. Users must export important files separately. Do not represent browser storage as cloud backup.

The cloud-storage adapter must use private buckets, short-lived signed URLs, per-user/project authorization, content hashes, resumable multipart uploads for large videos, explicit retention/deletion, and a restore path. Supabase should hold ownership/metadata; R2 should hold binary objects. Never expose service credentials in the browser.

## Known implementation boundary
The current milestone (v0.6.3) includes a Canvas 2D editor foundation, transform keyframes, onion skin preview, browser WebM export and a separate FFmpeg worker that encodes uploaded PNG sequences. The v0.6.3 increment adds a deterministic 16-bone humanoid rig template, validated skeleton topology, joint limits, forward kinematics, two-bone IK and sparse pose-keyframe interpolation. The editor can display/select rig bones on the canvas, edit a selected bone's rotation at the current frame, and manage pose keyframes. Mesh/skin deformation, drag-target IK handles, full rig authoring, project-aware server rendering, authenticated cloud storage, integrated render queue, MCP and automated visual QC remain future milestones.
