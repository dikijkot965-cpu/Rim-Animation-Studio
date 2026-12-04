# RIM Animation Studio

A modular 2D animation editor foundation, built with React, TypeScript and Vite.

## Live application

https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

Deployment is handled by GitHub Actions. The site is published from the production build in `dist/`.

## Current capabilities

- Canvas drawing with brush, rectangle and ellipse tools
- Layer visibility, locking and opacity
- Object selection, movement, duplication and deletion
- Timeline scrubbing and playback
- Transform keyframes and interpolation
- Character DNA records with a lock state
- Project validation, local persistence, import/export and PNG frame export
- Undo/redo and autosave

## Engineering layout

- `src/core`: domain types and project schema
- `src/animation`: animation interpolation
- `src/editor`: canvas interaction and rendering
- `src/storage`: project persistence
- `src/App.tsx`: editor composition and application state

## Roadmap

Character Studio, skeleton rigging, IK/FK, onion skin, scene/camera tools, render queue, video export, MCP interface, AI Director and automated visual quality checks are planned. They are not yet implemented.

## Development

```bash
npm ci
npm run test:core
npm run typecheck
npm run dev
```

Production build:

```bash
npm run build
```

The project is an early editor foundation, not yet a complete professional animation suite.
