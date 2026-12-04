# RIM Animation Studio

A modular 2D animation editor foundation, intended to grow into a hybrid web/desktop production studio.

## Current release

- Prepared source baseline: **0.2.0**.
- GitHub Actions source-import/build workflow: installed at `.github/workflows/import-and-build.yml`.
- The application source archive still needs to be uploaded to the repository root. After upload, the workflow extracts it, installs dependencies, runs tests, builds the app, stores the `dist/` output as an artifact, and commits the imported source plus lockfile.

## Published application

The intended GitHub Pages address is [https://dikijkot965-cpu.github.io/Rim-Animation-Studio/](https://dikijkot965-cpu.github.io/Rim-Animation-Studio/). The site becomes live after the source-import workflow succeeds and GitHub Pages is configured to use **GitHub Actions** under Settings → Pages.

## Import the prepared source

Upload `RIM-Animation-Studio-0.2.0-source.zip` to the repository root without renaming it. Then open **Actions → Import RIM Animation Studio source and build**. The workflow also supports manual execution through **Run workflow**.

## Engineering principles

- Separate domain logic from React presentation.
- Keep schema, validation, persistence, animation math, canvas interaction, and UI in distinct modules.
- Validate project data at persistence boundaries.
- Preserve backwards compatibility when evolving the project format.
- Prefer small, testable functions and explicit types over a monolithic application component.
- Run tests and a production build in CI before calling a version releasable.

## Planned architecture

These are roadmap areas, not claims that they are already implemented:

- Character Studio and persistent Character DNA
- Layered drawing and reusable assets
- Timeline, keyframes, interpolation, and onion skin
- Character rigs with skeletons and IK/FK
- Scene, camera, and shot management
- Rendering pipeline and export presets
- Optional MCP interface and AI-assisted directing
- Automated project validation and visual quality checks

## Current scope

Version 0.2.0 is an editor foundation, not a complete animation production suite. Rigging, IK/FK, MCP server, AI Director, professional renderer, and the full export pipeline remain future work.
