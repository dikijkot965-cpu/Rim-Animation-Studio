# RIM Animation Studio

Independent 2D animation production environment. Current milestone: **0.2.0**. The project is a working editor foundation, not yet a complete professional animation suite.

## Requirements
- Node.js 20+
- npm 10+

## Run
```bash
npm ci
npm run dev
```

## Verify
```bash
npm run typecheck
npm run test:core
npm run build
```

## Implemented in 0.2.0
- React + TypeScript + Vite application shell with pinned dependency versions
- Canvas 2D brush, rectangle and ellipse tools with live pointer preview
- Select and drag drawing objects; hit testing across visible unlocked layers
- Layer visibility, locking, duplication and deletion
- Character DNA editor for name, description, hair, eyes and clothing; explicit lock/unlock control
- Object transform keyframes (position, rotation, scale and opacity) with interpolation and shortest-path angle interpolation
- Timeline scrubbing, playback clock, frame stepping and duration editing
- Per-object keyframe creation at the current frame
- Undo/redo (Ctrl/Cmd+Z, Ctrl/Cmd+Y), delete and duplicate selected object, Space playback shortcut
- Debounced IndexedDB autosave plus manual save, project import/export with Zod validation
- Current-frame PNG export
- Scene background editing and multiple scenes

## Known limitations
- Character Lock currently protects the character passport from automated mutation by convention; the UI exposes explicit editing and unlock controls. It is not cryptographic access control.
- Canvas renderer is vector-like Canvas 2D object rendering; a full vector path editor, raster brush engine, masks, Bézier handles and onion-skin display are not implemented yet.
- Object rotation/scale/opacity keyframes are stored and interpolated; visual rendering uses these transforms, but the editor currently exposes keyframe creation and drag movement rather than dedicated numeric transform controls.
- No skeletal rig/IK/FK, AI image-generation provider, MCP server, render queue, FFmpeg video export, audio, or automated visual QC yet.
- IndexedDB is browser-local. Export `.rimanim` backups to move projects between devices.

## Project format
`.rimanim` is a validated JSON document. Schema version 1 is retained for compatibility; optional per-object keyframes extend the schema without breaking older projects.
