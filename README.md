# RIM Animation Studio

**Version 0.3.0 — editor foundation**

A modular 2D animation editor foundation built with React, TypeScript and Vite.

## Live application

Target URL: https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

GitHub Pages deployment requires Pages to be enabled for this repository. The Actions workflow builds the app and publishes downloadable build/source artifacts on every main-branch update.

## Implemented

- Canvas drawing: brush, rectangle and ellipse
- Object selection, movement, duplication and deletion
- Layer visibility, locking and opacity
- Timeline scrubbing and playback
- Transform keyframes with interpolation
- Frame-aware object movement, extracted into a domain mutation module
- Character DNA records with a lock state
- Project validation, local persistence, import/export and PNG frame export
- Bounded undo/redo history extracted from the editor shell
- Core tests for interpolation, history, mutations and locked-layer safety

## Architecture

- `src/core`: domain types, schema, history and project mutations
- `src/animation`: transform interpolation
- `src/editor`: canvas interaction and rendering
- `src/storage`: project persistence
- `src/App.tsx`: application composition

## Build and test

```bash
npm ci
npm run test:core
npm run typecheck
npm run build
```

## Next milestones

Character Studio, skeleton rigging, IK/FK, onion skin, scene/camera tools, render queue, video export, MCP interface, AI Director and automated visual quality checks remain planned work.

**Status:** this is an early editor foundation, not yet a complete professional animation suite and not certified as MIT-level. Version 0.3.0 prioritizes safer domain mutations, bounded history, test coverage and repeatable release artifacts.
