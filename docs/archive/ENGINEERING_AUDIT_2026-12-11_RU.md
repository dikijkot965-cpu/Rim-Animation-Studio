> **Historical snapshot (2026-12-11).** This report records the repository state at that date and is retained for audit history. It is not a description of current `main`; consult `STATUS_0.9.0_RU.md`, `REMOTE_STUDIO_MCP_RU.md` and `MCP_SECURITY_MODEL.md` for current contracts.

# RIM Animation Studio — engineering repository audit (2026-12-11)

## Scope and source of truth

- Product repository: `dikijkot965-cpu/Rim-Animation-Studio` (standalone product).
- Messenger repository: `dikijkot965-cpu/Rim` (separate product; no shared runtime or release pipeline).
- Default branch: `main`.
- Audited main HEAD: `84721c20a3c4ad3987b723bfd8c149ae5d1ad510`.
- Repository access: read/write confirmed for the authenticated GitHub connection.

## Branches, pull requests and integration decisions

The repository branch search returned more than 60 branches. The branch inventory includes dedicated experiments for:
- browser Canvas / Node rendering and alpha-aware Pixel-Diff;
- native 1920×1080 rendering;
- skeleton, FK/IK, character skinning and weighted mesh authoring;
- camera tracks, timeline virtualization, draggable keyframes and onion skin;
- MCP permissions, project integrity and durable tasks;
- local and distributed render workers, cancellation, storage quotas and worker concurrency.

The complete PR search returned PRs #1–#75; no open PR was returned. Relevant decisions:
- #75 (merged): production QC, durable AI tasks and distributed render queue. Its deployment prerequisites remain external.
- #73 (merged): deterministic freehand smoothing and pointer-sample bounds.
- #72 (merged): geometry-aware hit-testing.
- #71 (merged): skeleton/mesh/renderer malformed-input and complexity guards; superseded #70.
- #69 (merged): native 1920×1080 Canvas-vs-Node pixel-diff fixture.
- #68 (merged): timeline viewport resize handling.
- #67 (merged): MCP project integrity and concurrent mutation protection.
- #65 (merged): MCP permissions, complex mesh and camera/timeline regression.
- #64 (merged): animated character/camera Pixel-Diff coverage.
- #61 (merged): alpha-aware Pixel-Diff metrics; superseded #60/#59.
- #58 (merged): real Chromium Canvas pixel-diff harness.
- #57/#56/#55 (merged): cross-renderer interpolation and shortest-path rotation parity.
- #74 (closed, not merged): mirrored rig hit-test work; the PR is not assumed to be integrated merely because its branch exists. Its change was substantially represented by the merged #71/#72 work; verify any remaining diff before cherry-picking.
- #70 (closed, not merged): superseded by #71.
- #60/#59 (closed, not merged): superseded by the merged alpha-aware implementation #61.
- #44 (closed, not merged): superseded by #45.
- #28/#25 (closed, not merged): earlier work superseded by later merged timeline/mesh PRs.

No unmerged branch was copied into main during this audit. Branch names alone are not evidence of code quality or integration value.

## Current subsystem map

- `src/core`: project schema/types, mutations, history.
- `src/animation`: camera, interpolation, timeline, scene evaluation, skeleton, skinning, mesh deformation/authoring, geometry hit-testing, path smoothing and frame export.
- `src/editor`: CanvasStage, TimelinePanel, MeshAuthoringPanel, CloudSyncPanel, DistributedRenderPanel, ProductionControlPanel.
- `src/storage`: browser project/asset storage and cloud project transport.
- `src/quality`: deterministic frame continuity analysis and repair proposals.
- `services/mcp-server`: full Node MCP server, OAuth gateway, headless SVG/PNG renderer, project integrity/revisions and durable task tools.
- `services/render-worker`: local and Supabase-backed distributed queue, worker execution, object storage, lease/heartbeat and cleanup.
- `fixtures`: canonical `.rimanim` Pixel-Diff and cartoon scenes.
- `scripts`: core, mesh, camera, worker, MCP, cloud, quality, browser-parity and deployment-contract tests.

## Verified implementation boundaries

### Rendering / Pixel-Diff

- A real Chromium Canvas vs Node PNG harness exists and is wired to `npm run test:all`.
- The documented fixture collection contains 33 frame comparisons: vector/alpha, procedural character, native 1920×1080 weighted mesh/camera, and animated weighted-mesh/camera frames.
- Native 1920×1080 coverage is three sampled frames (1, 60, 120), not a full-duration or mobile performance certification.
- Metrics include exact and tolerant differing-pixel counts, percentages, RGBA channel errors, premultiplied-alpha visible differences and per-frame evidence.
- Documented thresholds are regression ceilings measured against existing baselines, not a claim of renderer identity. Text, imported images, masks, filters and editor overlays remain explicit fixture gaps.

### Animation

- Deterministic one-based frame evaluation, transform/pose interpolation, camera tracks, skeleton FK/IK, weighted mesh deformation, keyframe editing and onion skin are implemented.
- Browser/headless transform and pose parity has domain-level tests.
- Full professional Character Studio, facial rigging, multi-view model sheets, complete Bezier editing, raster brush dynamics and masks remain incomplete.

### MCP / cloud / rendering operations

- README describes 43 tools in the full Node MCP server.
- README's 2026-12-10 production snapshot describes Supabase `studio-mcp` v15 with 26 tools and a separate analysis-only Cloudflare MCP endpoint.
- Full Node MCP still requires its own HTTPS host and credentials. A source tree or container smoke test is not a public deployment.
- Distributed queue/worker implementation exists. The scheduled GitHub Actions worker is triggered every five minutes, uses one ephemeral runner, exits after 90 seconds idle and has a bounded runtime. It is not a continuously running worker fleet.
- Real authenticated cloud sync/render acceptance depends on a real Supabase Auth user and configured server-only secrets. Do not infer their existence from repository source.

## CI state at audit time

- The latest main commit returned by commit search is `84721c20a3c4ad3987b723bfd8c149ae5d1ad510`.
- The push workflow associated with that SHA returned `completed / cancelled`.
- The latest previously documented full green run is workflow #681 for commit `c90779c256a0e721b6980ca21f4cfd7e79034b91`.
- Therefore the current HEAD is **not certified by a completed green full CI run**. Do not report the build, browser Pixel-Diff, Docker smoke test or Pages deployment as passing for the current HEAD.

## P0/P1 follow-up

1. **P0 — CI evidence:** dispatch or otherwise obtain a fresh full CI run on the current main HEAD; inspect all steps and artifacts, not just the overall status.
2. **P0 — real-user acceptance:** create/use a dedicated test Supabase Auth account and verify project sync, revision restore and a real distributed render; avoid production user data.
3. **P1 — rendering coverage:** add browser/Node fixtures for text, imported images, masks, filters and editor overlay exclusion; keep exact and tolerant metrics separate.
4. **P1 — animation/editor:** add mobile pointer/touch E2E and broaden character rig/mesh visual-regression scenes.
5. **P1 — deployment:** distinguish the 43-tool Node MCP, 26-tool Supabase remote MCP and 3-tool analysis-only Cloudflare endpoint in all setup documentation.
6. **P2 — product completeness:** professional Character Studio, Bezier/raster authoring, full Scene/Camera Studio, media-library sync and multi-worker production hosting.

## Changes made by this audit

- Reconciled the 2026-12-09 status snapshot with the later README/workflow facts: Node MCP tool count, Supabase MCP deployment version/tool count and five-minute worker schedule.
- Added the cancelled current-HEAD CI result so an older green run cannot be misrepresented as validation of the latest code.
- Corrected the engine document's deployment boundary: the distributed queue code exists, while continuous multi-worker production operation remains an activation/deployment task.

This audit is read-only with respect to application code, Supabase schema and user data. No unmerged feature branch was integrated.
