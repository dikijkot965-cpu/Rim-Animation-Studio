# RIM Animation Studio — engineering audit snapshot

**Audit date:** 2026-12-18  
**Repository:** `dikijkot965-cpu/Rim-Animation-Studio`  
**Audited branch:** `main`  
**Audited code HEAD:** `21cc7e240630794fe9a3eb419b639e1df80d78ec`  
**Audit report commit:** `50ec336fdf139f399c4bda16a09a34fd703e0ffa`

> This is a source/GitHub/CI configuration audit snapshot, not a declaration that Studio 1.0 is production-ready. GitHub API inspection is not a substitute for local profiling, device testing, live authenticated user flows or a completed current-head CI run.

## 1. Repository boundaries

RIM Studio is a **standalone repository and deployable product**. The main RIM messenger repository `dikijkot965-cpu/Rim` contains its own MCP connection/authentication integration (`src/application/mcp-connection-*`, `rim-mcp` and `rim-mcp-manage` Edge Functions, OAuth bridge, migrations and tests), but its `main` tree does not contain the Studio editor or graphics engine.

Studio source of truth:
- React 18, TypeScript 5.7, Vite 5.
- Canvas 2D editor/compositor and SVG/vector geometry.
- Shared animation domain in `src/animation/`.
- Versioned JSON `.rimanim` project documents with Zod validation.
- IndexedDB project and asset storage, plus explicit Supabase project revision sync.
- Node.js MCP/headless renderer and a separate FFmpeg render worker.
- Supabase Edge Functions and a Cloudflare analysis gateway.

Do not merge the Studio runtime into the messenger bundle. Integrate through documented MCP/authentication contracts and independently deployed services.

## 2. Git inventory and branch disposition

At this snapshot:
- 80 branch refs were returned for the Studio repository.
- 3 pull requests are open: #79 (cross-project RIM Auth identity), #77 (deterministic animation evaluation), #76 (engineering audit/status documentation).
- 77 pull requests are closed; many foundational features have already landed, including scene evaluation, headless rendering, MCP, render queue, character mesh, camera tracks, alpha-aware Pixel-Diff, 1920×1080 fixtures and frame-by-frame drawing.
- The GitHub Releases endpoint returned an empty release collection. Tag enumeration was not confirmed by this read path.

The three open PR branches are **not safe to merge as-is**:
- #77: 52 commits ahead and 345 behind current `main`; it diverged from merge base `84721c20`. Its branch check was failing at the inspected head. The changes are valuable candidates for selective porting, but require rebase/port, fresh tests and a new review against current source.
- #76: 3 commits ahead and 345 behind; documentation-only. Reconcile its useful findings manually rather than merging the stale branch.
- #79: 9 commits ahead and 284 behind. It contains a cross-Supabase-project OAuth identity correction and migration. The PR description says the production database correction was applied, but that is not independently verified by this audit. Inspect migration state and current Edge Function source before porting.

Do not discard closed, unmerged branches automatically. Several contain useful alternate fixes or superseded versions. Compare their actual tree changes and test evidence before deciding whether to port or archive them.

## 3. Current implementation map

### Editor and graphics
Present in `src/editor/`, `src/core/` and `src/animation/`:
- Canvas editor, object selection/transforms, layers, timeline, camera controls and mesh authoring.
- Project schema, validation, mutations, history and raster-cel support.
- Scene evaluation, interpolation, camera transforms, skeleton FK/IK, pose evaluation, weighted mesh deformation and onion skin.
- Asset pipeline and PNG decoding.
- Browser export and headless rendering paths.

Known product gaps recorded in current architecture/engine documentation:
- Full professional Character Studio (multi-view model sheets, semantic face/body part editing and facial rigging).
- Full Bezier editing, masks and pressure/tilt-sensitive raster brushes.
- Consistent browser/headless rendering for imported images and text.
- Complete scene sequencing/transitions.
- Real mobile browser E2E and broad pointer/touch acceptance.
- Live authenticated cloud render acceptance and continuously hosted multi-worker operations.

### Rendering and Pixel-Diff
The current browser/Node harness explicitly expects **35 frame comparisons**:
- 15 vector/alpha frames.
- 4 standard procedural-character frames.
- 3 native 1920×1080 character/weighted-mesh frames.
- 11 animated weighted-mesh/camera frames.
- 2 native raster-cel frames.

The 3 high-resolution comparisons are included in both character and mesh category summaries; those category totals overlap. Metrics include exact and tolerant differing-pixel counts, percentages, premultiplied-alpha visible RGB, straight-RGBA diagnostics, per-channel means/maxima, alpha differences and difference bounds. Chromium renders the production Canvas path; Node renders PNGs through the headless software renderer. CI stores PNG evidence and a JSON report.

Pixel-Diff is a regression gate, not pixel identity. Documented thresholds are measured baselines and must not be widened simply to make CI pass. Text, imported-image, mask/filter and editor-overlay parity remain incomplete. SSIM is not currently used and must not replace channel-level metrics.

Audit correction in this batch: the documentation previously said 33 total comparisons while the harness already asserted 35. The harness now pins the explicit total of 35, and `docs/PIXEL-DIFF.md` explains the two raster-cel frames and the intentional overlap in high-resolution category summaries.

### Animation
The main branch contains the shared scene evaluator, camera and object/character interpolation, skeleton and weighted-mesh systems, multi-track timeline, onion skin and frame-bounded drawing cels. The open #77 branch contains further strict keyframe/frame/pose validation and browser/Node parity work, but is stale and must be selectively rebased. Keep one-based integer frame semantics, bounded tracks, finite numeric values and deterministic evaluation independent of UI playback cadence.

### Storage and history
The project format is versioned `.rimanim`; import/read validation and IndexedDB persistence exist. Cloud revision sync uses explicit user action, hashes and optimistic concurrency. Browser-local persistence is not a cloud backup. History and complex-operation boundaries require continued testing for multi-object edits, mesh authoring, timeline changes, raster exposures and recovery from interrupted writes.

### MCP and remote execution
Studio has separate local Node MCP, Supabase remote MCP, Cloudflare analysis gateway and render-worker surfaces. The local MCP server and remote MCP registry are distinct products with different transport, tool and permission boundaries. Writes must remain schema-validated, permission-scoped and revision-bound.

Registry inventory was checked directly in the current source arrays: `services/mcp-server/server.mjs` defines 64 unique local tool entries; `supabase/functions/studio-mcp/core.mjs` defines 57 unique remote tool entries before per-token scope filtering. The previous documentation was stale (architecture: 43 local; README: 49 remote; 2026-12-09 status snapshot: 42 local / 24 remote). README and architecture counts have now been corrected; the 2026-12-09 status document is explicitly marked historical. The last production deployment recorded in README remains version 15 / 26 tools on 2026-12-10; the current source count is not evidence that production has those tools.

The render-worker source includes durable queue and distributed execution components. Source presence and CI container tests do not establish continuous production hosting, multi-replica operation or a live user-owned cloud render.

## 4. CI finding and corrective work

The previous MCP workflow combined code verification and production deployment in one job. Its latest inspected run passed dependency installation, Deno type checks, syntax/database contracts, MCP/OAuth tests and local gateway/deployment tests, then failed only because `SUPABASE_ACCESS_TOKEN` was not configured for the deployment step.

That conflated a valid verification result with an unavailable deployment credential. It also obscured the distinction between "tests passed" and "production deployed."

Corrective change committed directly to `main`:
- `2acb014b008fb36e5e7f49920510a4c4c08426da` — split `verify-mcp` and `deploy-mcp`; deployment runs only after successful verification and only on main. Missing deployment credentials now produce an explicit skipped deployment and warning, not a false deployment claim or a failed code-verification job.
- `21cc7e240630794fe9a3eb419b639e1df80d78ec` — added regression coverage for optional deployment behavior, pinned Pixel-Diff to 35 comparisons and corrected the Pixel-Diff documentation count.

Verified run on the intermediate commit `2acb014`:
- MCP verification job: PASS.
- Deno type checks: PASS.
- MCP syntax and database contracts: PASS.
- Remote MCP core and OAuth/PKCE tests: PASS.
- Local MCP, Cloudflare gateway and deployment contract tests: PASS.
- Deployment step: SKIPPED because `SUPABASE_ACCESS_TOKEN` was unavailable.
- The workflow summary explicitly states that production was not updated.

The audited code HEAD `21cc7e2` triggered fresh MCP verification and full build/test workflows. At the time of the code snapshot, those runs were queued/in progress; no full-suite pass was claimed for that revision. The audit-only commit `50ec336` then added this report and its README link. It did not change runtime code or the MCP workflow; the full build/test workflow is expected to run again for the new main HEAD, and no passing result is claimed until that run completes.

## 5. Prioritized engineering backlog

### P0 — release integrity
1. Keep verification and deployment status separate in every workflow.
2. Establish reliable current-main CI completion; investigate cancellation/queue behavior before treating earlier green runs as current evidence.
3. Reconcile remote MCP source registry with the actually deployed endpoint; deployment requires the missing server-side credential and an explicit deployment confirmation.
4. Verify cross-project OAuth identity correction from #79 against current migrations, Edge Function source and production schema before porting.

### P1 — rendering and animation correctness
1. Port the valuable #77 deterministic animation validation selectively onto current main, with fresh browser/Node regression coverage.
2. Extend Pixel-Diff with imported image/text, masks/filters, editor overlays and more full-duration 1080p samples.
3. Add end-to-end checks for save → reload → undo/redo → export on complex projects and raster exposures.
4. Investigate remaining browser/software rasterizer differences from retained per-frame evidence; tighten measured thresholds only when renderer improvements justify it.

### P2 — product reliability and performance
1. Add real mobile browser and touch/pointer E2E.
2. Profile large projects, timeline virtualization, character meshes and full-resolution frame rendering.
3. Validate interrupted save/export recovery and storage quota behavior.
4. Verify the distributed queue on a persistent deployment with more than one worker; do not infer production capacity from CI.

### P3 — editor capability
1. Imported image and text objects with browser/headless parity.
2. Masks, Bezier editing and raster brush dynamics.
3. Professional Character Studio and facial rigging.
4. Scene sequencing, transitions and storyboard workflow.

## 6. Working rules for the next session

- Work against current `main`; do not merge stale branches wholesale.
- Before every write, re-fetch main HEAD and the target blob SHA; use an expected-SHA ref update for multi-file Git tree commits.
- Port branch work as small, logically grouped changes only after inspecting its current-main conflicts.
- Run the exact package scripts and CI workflows; preserve failed runs and evidence.
- Keep production deployment, external credentials, cloud hosting and live-user acceptance explicitly separate from source-code and CI claims.
- Update this audit when new tests, deployment evidence or feature work changes the actual state.
