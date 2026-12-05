# RIM Animation Studio

**Version 0.3.0 — editor foundation**

A modular 2D animation editor foundation built with React, TypeScript and Vite.

## Live application

Target URL: https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

GitHub Pages must be enabled in repository Settings → Pages → Build and deployment → GitHub Actions.

## Implemented

- Canvas drawing: brush, rectangle and ellipse
- Object selection, movement, duplication and deletion
- Layer visibility, locking and opacity
- Timeline scrubbing and playback
- Transform keyframes and interpolation
- Frame-aware project mutations and bounded undo/redo
- Character DNA records with a lock state
- Project validation, local persistence, import/export and PNG frame export

## Development

```bash
npm ci
npm run test:core
npm run typecheck
npm run build
```

Skeleton rigging, IK/FK, onion skin, scene/camera tools, video export, MCP and AI Director are roadmap items, not implemented features.
