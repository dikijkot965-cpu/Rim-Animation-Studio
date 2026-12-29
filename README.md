# RIM Animation Studio

**Version 0.9.0 development snapshot — offline rendering, MCP and visual parity**

A modular 2D animation production environment built with React, TypeScript, Canvas 2D, SVG geometry and independent Node.js rendering services.

## Documentation

- [Animation evaluation contract](docs/ANIMATION.md)
- [Audio Studio capabilities and limits](docs/AUDIO_STUDIO.md)
- [Offline Russian voiceover](docs/OFFLINE_VOICEOVER_RU.md)
- [Audio Studio and MCP mixer](docs/AUDIO_STUDIO.md)
- [Rendering pipeline](docs/RENDERING.md)
- [Testing guide](docs/TESTING.md)
- [Changelog](CHANGELOG.md)
- [RIM ID access to MCP projects in the web Studio](docs/RIM_ID_STUDIO_ACCESS_RU.md)

## Live application

https://dikijkot965-cpu.github.io/Rim-Animation-Studio/

GitHub Pages deployment is controlled by the repository's `RIM_PAGES_ENABLED` variable and the GitHub Actions workflow.

## Implemented editor and animation foundations

- Canvas drawing: brush, rectangle and ellipse
- Object selection, movement, duplication and deletion
- Layer visibility, locking, opacity and explicit z-order
- Timeline scrubbing, playback and multi-track object/character/skeleton lanes
- Pointer-based keyframe retiming and keyboard navigation
- Configurable onion-skin stack with up to four previous and next frames
- Object and character transform keyframes with linear/eased interpolation
- Skeleton FK, two-bone IK, joint limits and pose interpolation
- Character DNA records, explicit lock/unlock and reference asset IDs
- SVG character mesh authoring, weighted polygons, per-vertex bone influences and mesh QC
- Native full-frame RGBA8 raster cels with transparency, per-frame exposure, onion-skin display, pixel-region patching, brush/erase/flood-fill MCP tools, and visual frame readback
- Versioned `.rimanim` JSON projects, Zod validation, IndexedDB persistence, import/export and PNG frame export
- Browser WebM export (subject to browser/device limits)
- Integrated Audio Studio: offline Russian Piper voiceover, audio import, non-destructive timeline clips, up to 16 mixer buses, gain/pan automation, dialogue-driven music ducking, atomic dialogue blocks with clip-linked visemes, track EQ/compressor/delay/reverb, isolated stem export, stereo WAV mixdown and audio-enabled WebM/MP4 export (see `docs/AUDIO_STUDIO.md` and `docs/OFFLINE_VOICEOVER_RU.md`); MCP viseme lip-sync authoring and transcript-guided energy-assisted estimates are available, while phoneme-level recognition and forced alignment remain follow-up work

## Implemented production services

- Shared scene-evaluation and compositing primitives for frame evaluation
- Node.js headless PNG rendering, including procedural character rigs and weighted mesh deformation
- Project-to-video pipeline: the trusted distributed worker validates an immutable cloud `.rimanim` snapshot, rasterizes frames with the shared Node.js renderer, encodes MP4/H.264 with FFmpeg, and publishes a private checksum-addressed artifact
- Durable single-worker render jobs with on-disk manifests, restart reconciliation, retry, cancellation, quotas and retention
- Full Node MCP server with 111 local tools, local stdio and stateless Streamable HTTP transports
- High-level `studio_animate_transform` blocks create bounded, revision-safe character motion from explicit start/end transforms and easing.
- Remote Grok MCP video-export preflight (`studio_validate_video_export`) for render profile, visible content, Character DNA references and animation-track checks
- MCP project read/write with the same full Zod schema as the editor, SHA-256 optimistic concurrency, per-project serialized mutations, immutable revisions and restore
- Character DNA rig readback with nested named hierarchy, parent/child relationships, chain paths, joint limits, attachment ratios and computed rest/default world-space bone geometry; full character/layer timeline reads, batch range edits, multi-frame PNG readback and semantic frame diffs
- Scene composition templates (blank, dialog two-shot, walk-through and room preset), non-destructive character layout operations, and bone-aware take/put/hand-snap prop interactions
- Read-only scene quality review in local and OAuth-scoped remote MCP: bounded rendered-frame sampling, revision-bound technical continuity reports and approval-only repair proposals
- AI Director scene-plan creation; MCP Character DNA creation and scene instancing, layer/vector-object creation, layer metadata controls, object geometry/style patches, isolated object and camera keyframes, and scoped object/instance deletion, SVG/MP4 rendering and render-job lifecycle
- Browser Canvas vs Node PNG pixel-diff regression using real Chromium, canonical `.rimanim` fixtures, animated Character DNA/weighted mesh and native 1920×1080 weighted-mesh/camera frames plus native raster-cel RGBA parity plus imported PNG alpha/mirrored-image coverage (47 frame comparisons; see `docs/PIXEL-DIFF.md`)
- Sparse tiled RGBA cel format, MCP pixel editing, batch strokes, cel duplication, frame readback and compositing: `docs/RASTER_CELS.md`
- Animation and graphics engine contracts, coordinate conventions, resource limits and known gaps: `docs/ENGINE.md`
- Remote MCP protocol, tool domains, revision contract and deployment status: `docs/MCP.md`
- Remote MCP trust boundaries, OAuth scopes, token lifecycle and validation requirements: `docs/MCP_SECURITY_MODEL.md`

The MCP and render services are separately deployable. As of 2026-12-20, Supabase `studio-mcp` was **ACTIVE at version 44 with 94 deployed remote tools**, and `studio-render` was **ACTIVE at version 6**. The current source branch adds five remote MCP contracts (108 source tools); these additions are not considered deployed until the production deployment workflow succeeds. A deployed endpoint does not by itself prove that a real Grok account has completed OAuth or produced a signed-in user's MP4; those are separate end-to-end checks.

## Development and verification

```bash
npm ci
npm run test:all
npm run typecheck
npm run build
```

The browser parity test requires Chromium. CI provisions it and uploads the JSON metrics plus the browser and Node PNG evidence for each fixture frame.

## Storage and cloud synchronization boundaries

The editor stores projects and imported media in the current browser profile's IndexedDB. The **Cloud Project Sync** panel provides an explicit, user-initiated Supabase workflow: email/password sign-in, revision-aware project upload/download, and transfer of assets referenced by Character DNA. Project bytes and referenced assets are SHA-256 verified; revision updates use compare-and-swap to detect concurrent edits. The panel keeps the user JWT in component memory and does not accept a service-role key.

This is not background or automatic synchronization. Unreferenced items in the general media library, arbitrary video sources, and unrelated local assets are not included in the cloud manifest. Clearing browser site data can still remove local copies. Keep `.rimanim` exports and independent backups of important source media. A real authenticated cross-device round trip has not yet been verified; see `docs/SUPABASE_STUDIO_DEPLOYMENT_RU.md`.

The local HTTP Render Worker remains single-instance. The Supabase-backed distributed queue and Node.js + FFmpeg worker support both uploaded-frame jobs and direct immutable `.rimanim` snapshot jobs. They use lease/heartbeat fencing, bounded retries, owner/project/scene path validation, immutable MP4 artifacts, cancellation, terminal source-frame cleanup and crash-recovery cleanup. The GitHub Actions worker runs every 5 minutes and can also be started manually; it exits after 90 seconds of idle time and is capped at 55 minutes per run. It is ephemeral batch processing, not a continuously running server or real-time SLA. Activation requires repository Actions secrets `RIM_STUDIO_SUPABASE_URL` and `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`. The latest observed worker run skipped checkout, dependency installation, FFmpeg installation and job processing because these credentials were absent; a green skipped workflow is **not** evidence that any render was processed. Without the secrets, render jobs remain queued. A persistent Docker Compose worker is the alternative. Keep the service-role key exclusively in server-side secret storage. MCP HTTP requires a separate HTTPS deployment, strong distinct Bearer credentials (`RIM_MCP_READ_TOKEN`, `RIM_MCP_WRITE_TOKEN`, and optionally `RIM_MCP_TOKEN` for admin), and an exact-origin allowlist. Never put service tokens into project files or client bundles.

## Remaining product milestones

For the Grok-first-video workflow, follow [`docs/MCP_GROK_SETUP_RU.md`](docs/MCP_GROK_SETUP_RU.md): Grok authors and validates the cloud `.rimanim`, imports WAV voiceover, optionally authors viseme keyframes, then calls `studio_enqueue_scene_render`. The worker validates the immutable snapshot, rasterizes frames server-side, mixes PCM16 audio and encodes MP4/AAC with FFmpeg. On success, `studio_get_render_job` returns `job.result.audioIncluded` and a temporary account-scoped `download.url`. Browser-generated PNG uploads remain a supported compatibility path, but are not required for this direct scene-render workflow.

The current implementation is not yet RIM Animation Studio 1.0. Remaining work includes a full professional Character Studio (multi-view model sheets, face/part editing and facial rigging), advanced drawing tools (Bezier editing, masks and raster brushes), a complete Scene/Camera Studio, browser E2E on mobile input, character/mesh visual-regression fixtures, tighter cross-renderer pixel parity, background/automatic cloud synchronization and complete media-library sync, plus production deployment of multi-worker orchestration. Audio Studio is integrated but still lacks live FX monitoring, sample-accurate editing, streaming mixdown beyond the browser limit and phoneme-level lip-sync/forced alignment.

## Latest engineering audit (2026-12-20)

The current repository/branch/CI snapshot, production MCP v44, audio/lip-sync restoration, render-worker blocker, rendering coverage and prioritized engineering backlog are documented in [`docs/ENGINEERING_AUDIT_2026-12-20_RU.md`](docs/ENGINEERING_AUDIT_2026-12-20_RU.md). The audit distinguishes source implementation, CI verification and production deployment; it does not declare Studio 1.0 complete.

## Production quality and orchestration

The production-quality and cloud/distributed-execution milestone is documented in [`docs/PRODUCTION_QUALITY_AND_CLOUD_RU.md`](docs/PRODUCTION_QUALITY_AND_CLOUD_RU.md). It adds pixel-region and signature continuity checks, revision-bound repair proposals, SHA-256 backup manifests, authenticated Supabase project revision sync with history/restore, immutable frame uploads, a lease-fenced multi-replica FFmpeg render queue, and durable multi-stage MCP task controls. Production activation still requires Supabase migrations, server-only credentials, worker deployment, owner binding and ChatGPT MCP endpoint registration. External Supabase/storage deployment and credentials remain explicit operator prerequisites.


## Production deployment status (2026-12-20)

- Supabase `studio-mcp`: ACTIVE at version 44 (2026-12-20), 93 remote tools, OAuth 2.1 / PKCE gateway and read/write/render scopes. Production `audioTools.mjs` and `oauth.mjs` were compared against `main` after deployment; both match. A real Grok OAuth session and a signed-in user's final render are still not verified. Authentication remains a verified Supabase user JWT or a hashed personal `rim_mcp_` key.
- Supabase `studio-render`: ACTIVE, version 6; gateway JWT verification enabled, user ownership checked inside the function.
- Cloudflare OAuth gateway Worker `rim-studio-mcp-oauth`: version 9, 100% deployed; source matches `services/mcp-server/oauth-gateway-worker.mjs`, including upstream health probe and bounded route mapping.
- Supabase production migration history: 12 migrations, including source-frame cleanup tracking, owner-scoped artifact deletion and a private render-bucket MIME allowlist (`image/png`, `video/mp4`).
- MCP verification run #509 on `main` (`c67719216eda0f345872f44cd1a81b295df0a0cd`) passed: Edge Function typecheck, MCP syntax/database contracts, remote MCP + OAuth tests, local MCP and Cloudflare gateway tests. Full build/package + browser Pixel-Diff + container FFmpeg pipeline run #1574 was pending at the time of this snapshot.
- A successful CI FFmpeg fixture render is not evidence that a real signed-in user's cloud render has been completed. A live Grok-to-MP4 test still requires a connected personal MCP key, an owned cloud project and the two server-only GitHub Actions secrets.

## Asset Pipeline

Projects can carry a bounded, self-contained asset registry for character references, backgrounds, props, textures, effects, storyboards and audio. Each asset stores a stable ID, category, MIME type, extension, byte count, SHA-256, tags and binary payload. The current MCP contract accepts PNG, JPEG, WebP, GIF, MP3, WAV and OGG; SVG and executable formats are intentionally excluded.

Asset payloads are capped at 2 MiB each, 100 records per project and 9 MiB total raw asset bytes. Registration validates canonical base64, media signatures, byte count and content hash. Scene links reference asset IDs rather than copying the binary. Listing returns metadata only; reading an asset rechecks its integrity before returning bytes. Cloud and local MCP use the same project schema and asset validation module.

MCP operations: `studio_register_asset`, `studio_list_assets`, `studio_read_asset`, and `studio_set_scene_asset`.

