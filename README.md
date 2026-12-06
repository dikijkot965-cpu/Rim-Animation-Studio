# RIM Animation Studio

**Version 0.8.0 — multi-track animation timeline and mesh authoring**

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
- Object inspector and multi-track timeline lanes for drawing objects, character transforms and skeletal poses
- Click-to-scrub and keyboard navigation on each timeline lane; selecting a keyframe selects its owning object or character
- Timeline validation rejects duplicate keyframe IDs/frames and keys beyond the scene duration
- Character DNA skeleton foundation with a 16-bone humanoid rig, forward kinematics, two-bone IK and pose keyframes
- Weighted polygon mesh deformation and mesh authoring panel with vertex editing, bone influence assignment and mesh QC
- Character DNA records with a lock state
- Project validation, local persistence, import/export and PNG frame export
- Full-scene browser WebM export at project resolution/FPS
- Separate authenticated Node.js + FFmpeg render-worker MVP for encoding uploaded PNG frame sequences into MP4/H.264
- IndexedDB asset library for reference images, source files and video clips
- Storage quota estimates, browser-persistence request and asset download/delete
- Character reference links to locally stored asset IDs

## Development

```bash
npm ci
npm run test:all
npm run typecheck
npm run build
```

**Storage limitation:** projects and imported assets currently live in the browser's IndexedDB on this device and browser profile. They are not cloud-synced and may be cleared by browser/site-data cleanup. Export `.rimanim` projects and download important source assets as separate backups. Cloud object storage, account-based sync and direct project-to-worker integration remain future milestones.

Project-aware MP4/H.264 rendering, integrated render queue, cloud storage and camera tools remain roadmap items. Canvas-direct mesh vertex dragging, freehand topology editing, weight-paint brushes, advanced facial/clothing geometry, corrective shapes, MCP and AI Director are not implemented yet. The standalone worker currently encodes uploaded PNG frame sequences. Browser WebM export is implemented, with device/browser-dependent limits. Onion skin preview is implemented.
