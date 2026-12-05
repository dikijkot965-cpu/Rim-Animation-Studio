# RIM Animation Studio

**Version 0.6.0 — drawing controls, keyframes and local asset library**

A modular 2D animation editor foundation built with React, TypeScript and Vite.

## Live application

Target URL: https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

GitHub Pages must be enabled in repository Settings → Pages → Build and deployment → GitHub Actions.

## Implemented

- Canvas drawing: brush, rectangle and ellipse
- Object selection, movement, duplication and deletion
- Layer visibility, locking and opacity
- Timeline scrubbing and playback
- Transform keyframes with linear and eased interpolation
- Frame-aware project mutations and bounded undo/redo
- Linear, ease-in, ease-out and ease-in-out animation curves
- Optional adjacent-frame onion skin preview
- Configurable brush width, shape fill and outline
- Object inspector and editable keyframe strip
- Character DNA records with a lock state
- Project validation, local persistence, import/export and PNG frame export
- IndexedDB asset library for reference images, source files and video clips
- Storage quota estimates, browser-persistence request and asset download/delete
- Character reference links to locally stored asset IDs

## Development

```bash
npm ci
npm run test:core
npm run typecheck
npm run build
```

**Storage limitation:** projects and imported assets currently live in the browser's IndexedDB on the current device and browser profile. They are not cloud-synced and may be cleared by browser/site-data cleanup. Export `.rimanim` projects and download important source assets as separate backups. Cloud object storage (e.g. R2), account-based sync and a remote render worker are future milestones.

Skeleton rigging, IK/FK, scene/camera tools, video export, MCP and AI Director remain roadmap items. Onion skin preview is implemented.
