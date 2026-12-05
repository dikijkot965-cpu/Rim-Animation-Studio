# Architecture decisions

## Product boundary
RIM Animation Studio is a standalone repository and deployable product. It must not share runtime code or release pipelines with the RIM messenger.

## Current stack (0.4.0)
- React 18 + TypeScript 5 + Vite 5: editor UI and application shell; dependency versions are pinned for repeatable installs.
- Canvas 2D: deterministic preview and initial drawing tools.
- IndexedDB (`idb`): browser-local project persistence with debounced autosave.
- Zod: runtime validation for imported and saved `.rimanim` project documents.
- JSON `.rimanim`: versioned project interchange format; current schema v1 supports optional per-object transform keyframes and optional easing modes (`linear`, `ease-in`, `ease-out`, `ease-in-out`).
- Node.js MCP service: planned as a separate process; MCP is an orchestration interface, not a renderer.
- FFmpeg worker: planned external renderer, never a Cloudflare Worker workload.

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
- `animation`: deterministic transform interpolation and later rig evaluation.
- `storage`: IndexedDB persistence and project import/export.
- `mcp`: authenticated command interface (planned separate package).
- `renderer`: deterministic scene-to-frame and frame-to-video pipeline (planned external worker).

## Known implementation boundary
The current milestone (v0.4.0) is a real editable Canvas 2D editor foundation with transform keyframes and easing controls. It is not yet a full professional animation suite: skeletal rigging, IK/FK, onion skin, MCP, FFmpeg video export, render queue and automated visual QC are future milestones.
