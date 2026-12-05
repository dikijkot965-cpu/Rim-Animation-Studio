# RIM Animation Studio

**Version 0.4.0 — animation curve foundation**

A modular 2D animation editor foundation built with React, TypeScript and Vite.

## Live application

https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

## Implemented

- Canvas drawing: brush, rectangle and ellipse
- Object selection, movement, duplication and deletion
- Layer visibility, locking and opacity
- Timeline scrubbing and playback
- Transform keyframes with linear, ease-in, ease-out and ease-in-out interpolation
- Shortest-path rotation interpolation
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

## Roadmap (not yet implemented)

Skeleton rigging, IK/FK, onion skin, scene/camera tools, render queue, video export, MCP interface, AI Director and automated visual quality checks.

**Status:** an early editor foundation, not a complete professional animation suite and not certified as MIT-level.
