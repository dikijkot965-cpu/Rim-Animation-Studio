## Unreleased — dialogue production and mixer automation

- Fixed dialogue ducking at the scene boundary: the final scene frame is now included using an exclusive end-frame cap, and unsafe integer clip ranges are rejected before arithmetic. Added edge-case regression tests and kept the remote MCP runtime byte-identical.

- Added deterministic dialogue-driven music ducking with overlap merging, bounded attack/release ramps, mute/solo routing validation, explicit automation replacement and matching Voiceover-panel controls.
- Added atomic dialogue-block ingestion through local and remote MCP: PCM16 WAV asset, inferred timeline duration, audio clip and optional estimated clip-linked viseme keys in one revision-bound mutation.
- Kept browser-local Piper inference and transcript-estimated visemes explicit; the dialogue-block MCP operation does not claim server-side TTS or phoneme-level forced alignment.
- Added regression coverage for audio routing, automation replacement, WAV asset registration, duration inference, linked visemes and MCP write-scope enforcement.

## Unreleased — scene composition and prop interaction tools

- Added schema-valid blank, dialog two-shot, walk-through and room scene templates using the existing `.rimanim` data model.
- Added non-destructive character layout operations for baseline/center alignment, even spacing, facing and pair distance; all transform keys retain their frame/easing data and relative motion.
- Added bone-aware take, put and hand-snap prop helpers using the evaluated rig endpoint; frame collisions require explicit replacement and unrelated object keys are preserved.
- Exposed the operations through local Node MCP and OAuth-scoped remote MCP with revision-bound writes, shared runtime parity and regression coverage.

## Unreleased — Character pose library

- Added a character-specific named pose library with bounded save/list/delete, exact-frame apply and shortest-path blend through local and remote MCP.
- Added strict project validation for pose count, unique names, rig bone references and joint limits; legacy `.rimanim` projects remain compatible.
- Added deterministic tests for replacement, deletion, invalid bone data, locked DNA, frame collision protection and angular blending.

# Changelog

## 2026-12-27 — Voiceover lip-sync collision safety

- Fixed voiceover insertion deleting manually authored mouth keyframes inside the generated speech interval. Existing manual and other-clip keys now take precedence at frame collisions.
- Added bounded, interval-preserving sampling when the 1,000-keyframe budget is nearly exhausted; the generated track retains its terminal rest key instead of truncating the speech tail.
- Added regression coverage for manual-key preservation, linked-key collisions, key-budget exhaustion and source immutability.
- Unified Piper synthesis with the shared NFC-aware paragraph splitter; phonemizer inputs are bounded to 220 Unicode code points and retain comma/clause pauses.


## 2026-12-27 — Headless rig constraint evaluation

- Added `studio_camera_shake` to local and remote MCP: deterministic multi-frequency handheld motion, damped envelope, zero-offset range boundaries, explicit collision replacement and bounded sampled keyframes.
- Added camera-shake unit tests and registry/feature-flag assertions; corrected MCP documentation to reflect that browser Canvas preview already renders the active viseme key.
- Fixed a camera rendering parity defect: the Node headless renderer now applies cubic-Bézier easing to camera tracks instead of silently falling back to linear interpolation; local and remote renderers are synchronized and covered against the browser evaluator.

- Project import now rejects malformed constraint arguments, unknown bone references, invalid pin topology and frame ranges beyond scene duration in both local and remote `.rimanim` schemas.
- Deployment-contract tests verify that the remote MCP bundle receives the shared constraint evaluator and that the local production image includes the same runtime dependency.

- Fixed a renderer parity defect: local Node and Supabase remote MCP headless frame rendering now evaluates each character instance's rig constraints after animation layers and secondary motion.
- Scene-space aim/look-at/pin targets are converted using the evaluated instance transform through the shared constraint solver; active frame ranges and joint-limit clamping remain authoritative.
- Added a regression test that compares actual rendered PNG bytes for active versus inactive look-at constraints, proving that the rendered frame changes only while the constraint is active.
- Fixed the Render Worker and distributed Render Worker production images to package `src/animation/constraints.mjs`, which the shared headless renderer imports at runtime; added dependency-closure coverage for all three production images.


## 2026-12-25 — animation and image-render parity hardening

- Enforced cubic Bézier control bounds at project import and in browser animation evaluation; synchronized the remote Studio MCP schema copy.
- Aligned Node object-keyframe scale validation with the schema and browser evaluator. Signed scales support mirrored objects; magnitudes below 0.01 remain rejected.
- Added a dedicated embedded RGBA PNG fixture covering alpha compositing, asset lookup, layer/object opacity and mirrored transforms.
- Expanded Chromium Canvas vs Node Pixel-Diff to 47 frame comparisons with a strict imported-image gate: 0% tolerant pixel mismatch, 0.0027 mean channel error, maximum channel delta 1, and exact alpha parity in the recorded CI run.
- Added regression coverage for camera, object, character and pose cubic Bézier validation, signed object transform parity and imported PNG rendering.

## 2026-12-22 — mirrored character IK and foot-plant coordinates

- Fixed editor IK target conversion for mirrored and non-uniformly scaled characters by using a shared inverse-transform helper that preserves signed scale.
- Applied the same inverse transform to the Foot Plant world-horizontal direction; singular/non-finite transforms now fail closed.
- Added numerical regression coverage for mirrored X scale, non-uniform Y scale, rotation and foot orientation.

## 2026-12-21 — AAC scene-duration enforcement

- Bound project MP4 AAC output to the exact scene duration derived from `frameCount / fps`, using explicit audio padding and an output duration cap without asynchronous timestamp resampling.
- Strengthened the FFmpeg argument regression test and the real project-to-MP4 acceptance test: decoded stereo PCM must span at least 4.9 seconds and retain measurable signal energy in the final 0.5 seconds.
- Full main-branch CI acceptance is pending; this entry records the implementation, not a claim that the AAC defect is resolved.

## 2026-12-20 — Canvas viseme regression test correction

- Corrected the procedural-character renderer assertion to compare against the baseline ellipses emitted by the complete character, rather than incorrectly expecting the entire character draw to emit only one ellipse. The assertion now verifies that `open` adds exactly one ellipse over the `rest` baseline and that `rest` adds none.

## 2026-12-20 — CI execution reliability

- Changed main-branch CI concurrency to cancel superseded pushes, bounded the complete build job to 90 minutes and the combined regression-suite step to 35 minutes.
- Rotated the concurrency group to `rim-animation-studio-ci-v2` to bypass a legacy in-progress run that had held the old group for more than two hours. This is a queue-recovery measure; it does not claim the old test suite passed.
- Documented CI timeout and queue diagnosis in `docs/TESTING.md`.

## 2026-12-20 — Voiceover, audio MCP and cloud MP4 audio

- Added four on-demand Russian Piper medium voice profiles: Ruslan, Irina, Dmitri and Denis. Only the selected ONNX session remains active in memory; model/config assets are cached in IndexedDB.
- Preserved the selected voice ID and source text in project audio-asset metadata.
- Fixed project-schema handling so bounded partial mixer FX settings survive validation and persistence instead of being stripped.
- Added thirteen remote MCP audio tools for runtime status, timeline readback, mixer-track/clip CRUD, atomic batch clip updates, WAV voiceover attachment and viseme lip-sync authoring/readback.
- Added least-privilege OAuth scope mapping: project, audio timeline and lip-sync reads use studio:read; audio writes use studio:write; MP4 jobs use studio:render.
- Deployed Supabase `studio-mcp` version 44 with 92 remote tools; retained the existing `studio-render` version 6.
- Added browser Canvas viseme rendering for procedural and mesh-backed characters, wired to the active scene mouth keyframe and covered by the weighted-mesh Pixel-Diff fixture.
- Added deterministic Node-side stereo PCM16 mixdown for distributed project MP4 rendering. It includes clip/track gain, pan, mute/solo, automation and fades, then FFmpeg muxes AAC.
- Added a five-minute / 64 MiB cloud audio-render limit, audio preflight reporting, regression tests and updated architecture/audio/MCP documentation.

### Explicit limitations

- Piper inference remains browser-local. Remote MCP can import a generated PCM16 WAV from Piper or an external voice provider and manage its timeline, but cannot start an ONNX session inside a browser tab.
- Transcript-guided lip-sync is an energy-assisted viseme estimate, not ASR, phoneme recognition or forced alignment; manual readback and correction are required.
- The GitHub Actions FFmpeg worker safely skips when `RIM_STUDIO_SUPABASE_URL` or `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY` is absent; the latest observed run skipped all processing steps.
- The cloud Node mixdown does not yet reproduce the browser EQ/compressor/delay/reverb rack exactly.
- The separate public analysis edge and the Render Worker deployment are independent from the deployed studio-mcp Edge Function.
