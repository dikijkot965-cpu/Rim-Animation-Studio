# RIM Studio MCP

## Source registry and deployment verification

Source snapshot: 2026-12-28.

- Local Node MCP registry: **118 tools** total, including the shared audio tools and local Render Worker synthesis entry points.
- Remote Supabase Edge MCP exposes server-side Piper synthesis through the authenticated Render Worker when its URL and token are configured as Supabase Function Secrets.
- Remote Supabase Edge MCP registry: **115 tools**, asserted by `scripts/test-studio-mcp-core.mjs`.
- The local and remote registries intentionally have separate tool inventories; do not assume their counts or feature flags are interchangeable.
- Both expose the animation, rig, facial-performance, camera, scene composition, semantic review, audio and render contracts listed below.
- Transport: stateless Streamable HTTP / JSON-RPC.
- Authorization: OAuth 2.1 with PKCE S256 and per-token scopes.

Production deployment verified (2026-12-28): Supabase `studio-mcp` ACTIVE version **47**, `verify_jwt=false`, with the 109-tool remote registry and bundle SHA-256 `bcf19f0b655850a954bfa88f07f4987e7a1a7ecf29f8cd0c4a168c82803509ca`. Supabase `studio-render` remains ACTIVE version 6 in the same project. Version 46 had a stale deployed `_shared/src/animation/rigReadback.mjs` that omitted `getProportionAdjustedRig`, causing a module-load `BootFailure` and HTTP 503 responses on OAuth token refresh. Version 47 restores the missing export from the canonical source; the deployed bundle was read back and checked, and no new boot-failure entries appeared after the deployment window. The Cloudflare OAuth gateway remains version 9 and continues to proxy the same MCP resource URL.

A deployed MCP endpoint is not proof that a real Grok OAuth session has completed. A signed-in user's final MP4 also requires a working distributed render worker.

## Tool domains

| Domain | Capabilities |
|---|---|
| Projects and revisions | List/read/create/update projects, immutable revisions, SHA-256 optimistic concurrency and restore |
| Character DNA and rig | Character/mesh/rig readback, bone hierarchy, rest pose, joint limits, pose evaluation and named-pose authoring; bounded eye, gaze, brow, jaw and smile performance tracks |
| Animation and camera | Full character/layer timelines, named-pose clip transitions, keyframes, batch range edits, procedural cycles, path animation, camera shots, camera moves and camera follow, and deterministic handheld camera shake |
| Scene composition and prop interaction | Blank/dialog/walk-through/room templates, non-destructive character layout, and rig-evaluated take/put/hand-snap object keyframes |
| Rig constraints | Atomic aim/look-at, two-bone pin and parent-orientation constraint stacks with frame ranges, weights and joint-limit validation |
| Frames and raster | Single/range PNG readback, RGBA raster cels, pixel editing, compositing and semantic frame diffs |
| Quality review | Bounded sampled-frame continuity analysis, technical quality findings, revision-bound reports and approval-only repair proposals |
| Audio and mixer | Voiceover status, server-side Piper synthesis (`studio_audio_synthesize_voiceover`, with the legacy `studio_audio_generate_dialogue_block` alias), WAV attachment, timeline readback, mixer-track/clip CRUD, batch clip edits, gain/pan automation, dialogue-driven music ducking, atomic dialogue-block creation with optional linked visemes, and fades |
| Lip-sync | Read/set viseme keyframes and transcript-guided energy-assisted estimation |
| Rendering | Export preflight, idempotent enqueue, status polling, cancellation and account-scoped MP4 download |

## Scene quality review

`studio_analyze_scene_quality` is exposed by both the local Node MCP and the OAuth-scoped remote MCP. It renders 2–16 bounded semantic samples (8 by default): scene boundaries, authored transform/pose/viseme/camera keyframes, active pin-contact range boundaries, shot markers and detected numeric motion extrema are prioritized; evenly spaced frames fill remaining slots. It runs the technical continuity analyzer and returns per-frame selection reasons. The report is bound to the exact project-file SHA-256 so a repair proposal can be associated with the reviewed revision. The operation is read-only. Each sample is limited to 2,097,152 pixels and the aggregate decoded RGBA budget is 128 MiB.

Rig constraints are evaluated in actual local Node and remote MCP headless frame renders, not only in pose readback. The renderer applies aim/look-at, pin and parent constraints after animation layers and secondary motion. The same shared evaluator handles frame ranges, target-space conversion, blending weights and joint limits.

The analyzer reports technical proxies such as large frame-to-frame changes, exposure clipping, low visual variance and caller-supplied character signature/motion findings. It does not judge artistic quality, infer character identity, or guarantee detection of defects between sampled frames. Use `studio_quality_repair_plan` to turn a report into approval-only proposals; no automatic scene mutation occurs.

The report also includes a static animation-graph summary: authored transform/pose/camera tracks, keyframe counts, linear-easing segments, long interpolation spans, active rig constraints and viseme-key counts. Pose values outside the Character DNA joint limits are reported as high-severity findings. The rig-stability pass evaluates the same sampled frames after animation layers, secondary motion and constraints, and reports explicit foot-pin residuals (`foot_sliding`), crossings between non-hierarchical 2D bone segments (`bone_intersection`) and skeleton endpoints outside the camera frame (`out_of_frame`). It uses proportion-adjusted bone lengths, the evaluated instance transform and sampled camera translation/zoom/rotation. These are bounded technical proxies: foot-contact checks require an explicit pin constraint on a recognizably named foot/ankle/paw/toe bone; segment checks are not mesh collision tests; frame checks do not include raster or skinned-mesh silhouettes. Semantic sampling improves coverage of authored events but remains bounded to 16 frames; short-lived defects between selected frames can still be missed. Long spans and linear easing remain review observations, not automatic defects.

## Rig readback geometry

`studio_read_character_rig` retains the source Character DNA `length` for each bone and also returns `effectiveLength`, the actual local-space length after the same head/torso/limb proportion clamps used by the browser character renderer. Rest/default/current world-space coordinates are evaluated from effective lengths, then transformed by the requested instance transform when one is supplied. The response includes the normalized effective proportion factors. This keeps rig diagnostics, constraint solving and rendered character proportions comparable without losing the authored source dimensions.

## Authorization scopes

- `studio:read`: project, scene, rig, timeline, frame, asset, audio timeline and lip-sync read operations.
- `studio:write`: project, character, animation, asset, audio clip, mixer and viseme mutations.
- `studio:render`: enqueue/cancel server render jobs and access render operations.

Unknown tools default to `studio:write`; they do not silently receive read or render permissions. The consent screen describes the audio and mixer access granted by `studio:write`.

## Revision and mutation contract

Every project mutation must use the latest `expectedSha256`. A successful mutation returns a new project SHA-256; subsequent writes must use that value. Do not reuse a stale revision hash or issue parallel writes to the same project. Read the timeline again after batch edits to confirm the final state.

## Audio workflow

1. Generate speech through Piper in the Studio browser tab, through the local Node MCP Render Worker tool, or through an external Voice provider.
2. For one-call local generation, use `studio_audio_generate_dialogue_block` with project name, scene ID, current project SHA-256, text, voice ID and start frame. The local MCP sends the request to its authenticated Render Worker; the worker runs Piper CLI and returns a validated PCM16 WAV. This tool is not exposed by the remote Supabase Edge MCP. Convert external audio to PCM16 WAV (mono or stereo, 8–96 kHz) before importing; timeline clips do not accept MP3.
3. For an already-generated WAV, attach it through `studio_audio_attach_voiceover`; pass a Piper `voiceId` only for Piper output. Omit it for an external provider so the asset is marked `external`, not mislabeled as a Piper voice.
4. Read the timeline, retain the returned clip ID and latest project SHA-256, then update clips/tracks using the new revision hash.
5. The project asset cap is 2 MiB per asset and 9 MiB total. A scene supports up to 128 audio clips and 16 mixer tracks. Server mixdown is limited to five minutes / 64 MiB WAV.

Cloud MP4 audio mixdown includes clip/track gain, pan, mute/solo, automation and fades. The browser EQ/compressor/delay/reverb rack is not yet reproduced exactly by the Node worker.

## Lip-sync contract

- `studio_audio_read_lipsync`: read current viseme keyframes.
- `studio_audio_set_lipsync`: write or clear `rest`, `closed`, `open`, `wide`, `round`, `teeth`, `fv` and `tongue` keyframes.
- `studio_audio_align_lipsync_from_transcript`: estimate visemes from Russian transcript timing and WAV speech-energy regions.

Transcript-guided alignment is **not** ASR, phoneme recognition or forced alignment. It is an initial estimate and must be checked with `studio_get_frames`; correct it with `studio_audio_set_lipsync`. Server-side PNG readback and MP4 rendering draw the viseme keyframes. The browser Canvas preview also evaluates the active viseme key at the current playhead and passes it into the character skinning renderer. The same compact viseme vocabulary is used in the editor and headless renderers.

## MP4 result contract

1. Run `studio_validate_video_export`.
2. Enqueue with `studio_enqueue_scene_render` and a unique idempotency key.
3. Poll `studio_get_render_job`; do not enqueue a duplicate on every poll.
4. For a video with sound, require `job.status === "succeeded"` and `job.result.audioIncluded === true`. The worker reports AAC codec metadata.
5. Download from `download.url`; it is account-scoped and expires after 3600 seconds.

### Worker activation

The GitHub Actions worker is ephemeral, scheduled every five minutes and manually dispatchable. It requires repository Actions secrets:

- `RIM_STUDIO_SUPABASE_URL`
- `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`

The latest observed worker run skipped checkout, FFmpeg installation and job processing because these credentials were absent. A successful skipped workflow is not evidence that a render was processed; jobs remain queued until the secrets are configured or a persistent Docker Compose worker is running. Keep the service-role key exclusively in server-side secret storage. Never give it to Grok or the browser.

## Further documentation

- [Grok first-video setup](MCP_GROK_SETUP_RU.md)
- [MCP security model](MCP_SECURITY_MODEL.md)
- [Audio Studio](AUDIO_STUDIO.md)
- [Animation engine](ANIMATION.md)
- [Pixel-Diff](PIXEL-DIFF.md)
- [Production deployment](SUPABASE_STUDIO_DEPLOYMENT_RU.md)



## Scene composition tools

\`studio_create_scene_template\` appends one schema-valid scene using \`blank\`, \`dialog-two-shot\`, \`walk-through\` or \`room-preset\`. The dialog template requires exactly two Character DNA IDs; walk-through requires at least one. Character instances receive initial transforms and camera framing. The room preset adds editable vector geometry for the walls, floor and window.

\`studio_layout_characters\` applies \`align-bottom\`, \`align-center-y\`, \`space-evenly-x\`, \`face-each-other\` or \`keep-distance\` to 2–8 selected character instances. The helper applies the same transform offset to every authored keyframe, so timing and relative motion remain unchanged. \`keep-distance\` is limited to exactly two instances. Both tools are revision-bound writes and default to \`studio:write\`.

These tools are present in the source registries on the feature branch. They are not represented as deployed to the production Supabase MCP endpoint until a separate deployment workflow succeeds.


\`studio_prop_interaction\` authors a prop take, put or exact-frame hand snap using the selected character's evaluated hand-bone world endpoint. It reads the active Character DNA rig and current pose, then writes object transform keys. The tool preserves unrelated object keys, refuses locked layers and requires explicit \`replaceExisting=true\` when a target frame already exists. Put requires a release target in scene coordinates; optional offsets control hand contact alignment.

The interaction helper creates keyframes rather than a persistent parent/hand constraint. It does not claim continuous rigid attachment between samples or perform mesh collision detection.


## Scene duration authoring

Both local Node MCP and remote Supabase Edge MCP expose `studio_set_scene_duration`. It uses the current project SHA-256, changes only the selected scene duration, and relies on the shared project schema to reject shortening that would orphan existing keyframes, drawing exposures, raster cels, camera keys or audio clips. Starter project creation accepts `durationSeconds` values of 8, 12, 15 or 20; the default is 12 seconds at 24 FPS. The source registry now contains 115 remote tools. The currently deployed Edge registry remains unchanged until PR #106 is merged and the deployment workflow runs.


## Character presets

Both MCP servers expose `studio_apply_character_preset` for `female-casual`, `male-casual`, `neutral-hoodie` and `messenger-user`. The operation requires the current project SHA-256, rejects locked Character DNA, increments the character revision, and regenerates a validated weighted polygon mesh from the rig. The starter project now includes a renderable mesh instead of relying only on the capsule fallback.


### Remote server-side Piper synthesis

The remote MCP exposes `studio_audio_synthesize_voiceover`. It sends only text and a voice profile to the authenticated Render Worker, validates the returned PCM16 WAV (2 MiB maximum), and atomically adds the audio asset and timeline clip using the project's expected SHA-256. No base64 audio is sent in the MCP tool arguments. Configure the Supabase Edge Function secrets `STUDIO_RENDER_WORKER_URL` (HTTPS base URL) and `STUDIO_RENDER_WORKER_TOKEN` (the same secret as the Render Worker's `RIM_RENDER_TOKEN`). Without both secrets, voiceover status correctly reports server-side synthesis as unavailable; browser-local Piper and WAV attachment remain available.


### Distributed worker queue diagnostics

`studio_get_render_job` now returns `workerConfigured`, `workerId`, `leaseExpiresAt`, `heartbeatAt` and `queuedBecause`. The latter distinguishes missing worker credentials (`secrets_missing`), an active lease (`lease_held`) and a job not yet claimed by a worker (`no_worker`). The deploy workflow publishes only a boolean readiness flag to the Edge function; it never copies the service-role key into the MCP runtime. For a persistent external worker, set the repository variable `RIM_STUDIO_EXTERNAL_WORKER_CONFIGURED=true`; for the scheduled Actions worker, configure `RIM_STUDIO_SUPABASE_URL` and `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY` secrets.


`studio_list_queued_jobs` provides an owner-scoped view of queued, leased and running jobs, with the same worker readiness and lease diagnostics as `studio_get_render_job`. Raw render payloads are never returned.
