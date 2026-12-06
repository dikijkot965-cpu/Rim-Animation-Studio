# RIM Animation Studio

**Version 0.8.4 — multi-frame onion skin and draggable timeline**

A modular 2D animation editor foundation built with React, TypeScript and Vite.

## Live application

Target URL: https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

GitHub Pages must be enabled in repository Settings → Pages → Build and deployment → GitHub Actions.

## Implemented

- Canvas drawing: brush, rectangle and ellipse
- Object selection, movement, duplication and deletion
- Layer visibility, locking and opacity
- Timeline scrubbing and playback
- Multi-track lanes for object transforms, character transforms and skeletal poses
- Click-to-scrub and keyboard navigation on every lane, with one-based frame mapping and boundary clamping
- Drag-and-drop keyframe retiming on object, character-transform and skeletal-pose tracks (mouse, pen and touch)
- Configurable onion skin stack with 0–4 previous/next frames, distance-based fading and opacity control
- Keyboard keyframe nudging with Arrow keys and Home/End frame snapping; occupied frames and scene boundaries are protected
- Character transform keyframe editing for position, rotation and independent X/Y scale, including explicit key deletion
- Transform keyframes with linear and eased interpolation
- Frame-aware project mutations and bounded undo/redo
- Linear, ease-in, ease-out and ease-in-out animation curves
- Optional adjacent-frame onion skin preview
- Configurable brush width, shape fill and outline
- Object inspector and editable keyframe strip
- Character DNA records with a lock state
- Project validation, local persistence, import/export and PNG frame export
- Full-scene browser WebM export at project resolution/FPS
- Separate authenticated Node.js + FFmpeg render-worker MVP for encoding uploaded PNG frame sequences into MP4/H.264
- IndexedDB asset library for reference images, source files and video clips
- Storage quota estimates, browser-persistence request and asset download/delete
- Character reference links to locally stored asset IDs

**Актуальное техническое состояние:** [docs/STATUS_0.8.4_RU.md](docs/STATUS_0.8.3_RU.md). Этот документ приоритетнее исторических handoff-файлов.

## Development

```bash
npm ci
npm run test:all
npm run typecheck
npm run build
```

**Storage limitation:** projects and imported assets currently live in the browser's IndexedDB on this device and browser profile. They are not cloud-synced and may be cleared by browser/site-data cleanup. Export `.rimanim` projects and download important source assets as separate backups. Cloud object storage, account-based sync and direct project-to-worker integration remain future milestones.

Project-aware MP4/H.264 rendering, integrated render queue, cloud storage, full visual Character Studio, advanced rig editing, scene/camera tools, MCP and AI Director remain roadmap items. The standalone worker currently encodes uploaded PNG frame sequences. Browser WebM export is implemented, with device/browser-dependent limits. Onion skin preview is implemented.
