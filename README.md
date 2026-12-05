# RIM Animation Studio

**Version 0.5.0 — drawing controls, object inspector and keyframe editing**

A modular 2D animation editor foundation built with React, TypeScript and Vite.

## Live application

https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

## Implemented

- Canvas drawing with brush, rectangle and ellipse tools
- Configurable brush width, outline color and shape fill color
- Object selection, movement, duplication and deletion
- Object inspector: position, dimensions, opacity, rotation, scale, outline, fill and stroke width
- Keyframe strip for the selected object, direct frame navigation, one-frame nudging and keyframe deletion
- Keyframe-aware property editing: transform changes create/update the key at the current frame
- Layer visibility, locking and opacity
- Timeline scrubbing and playback
- Transform keyframes with linear and eased interpolation
- Optional adjacent-frame onion skin preview
- Character DNA records with a lock state
- Project validation, local persistence, import/export and PNG frame export
- Bounded undo/redo and automated core tests

## Development

```bash
npm ci
npm run test:core
npm run typecheck
npm run build
```

Still on the roadmap: vector/path editing, character part editor, skeletal rigging, IK/FK, camera/scene tools, audio timeline, render queue, video export, MCP, AI Director and visual QC.

This is an evolving editor foundation, not yet a complete production animation suite.
