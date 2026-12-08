# Production quality, cloud storage and distributed execution

## Continuity and image quality analysis

`src/quality/continuityAnalyzer.mjs` provides deterministic analysis over decoded RGBA frame buffers. It computes sampled RGB deltas, possible flicker transitions, exposure clipping, low-variance frames, identity/wardrobe drift and landmark velocity/acceleration anomalies. Identity and clothing checks compare caller-provided signatures or derive compact color-grid signatures from per-frame pixel-space character/clothing regions. The character tracker must supply those regions; `sample.frame` is a 1-based index into the analyzed sequence and region coordinates are pixel-space rectangles. The analyzer does not perform automatic character segmentation or tracking. Input bounds are explicit (300 frames, 8,294,400 pixels per frame, 100 tracks and 300 samples per track by default).

The report includes confidence labels and limitations. A large frame difference is only a possible flicker because cuts and camera motion can be intentional. Technical image statistics are not a substitute for human artistic judgment.

`planMinimalRepairs` emits revision-bound, approval-required proposals scoped to one character/frame or one transition. It never edits a scene. The caller must apply an approved patch using the project's normal optimistic-concurrency write path and rerun QC.

## Backups

`src/storage/backupManifest.mjs` creates and verifies SHA-256 manifests for the project and every relative-path asset. It rejects traversal, duplicate paths, missing assets, modified bytes and unlisted files. Use Web Crypto so the same code runs in browsers and Node 20+. A manifest verifies integrity; it is not itself a backup destination.

## Cloud project synchronization

`src/storage/cloudProjectSync.mjs` provides revision-aware synchronization. `src/storage/supabaseProjectTransport.mjs` implements the Supabase Auth + private Storage + PostgREST transport using the user's access token, never a service-role key. Apply `supabase/migrations/202612070002_cloud_project_sync.sql` to create private buckets, owner-scoped RLS policies, immutable SHA-256 project revisions and atomic compare-and-swap head updates. Authenticated clients cannot overwrite or delete stored project revisions. The transport also exposes `uploadRenderFrame` for immutable PNG frame uploads.

The caller must supply the current Supabase user ID and access token and handle token refresh. The project editor is not yet wired to invoke cloud sync automatically, and arbitrary referenced media assets still need their own synchronization workflow. A failed concurrent revision commit can leave an unreferenced content-addressed object; add a retention-aware garbage collector before enabling automatic cleanup.

## Distributed render queue

The baseline migrations `202612070001_distributed_render_queue.sql` and `202612070002_cloud_project_sync.sql` are applied to the selected Studio Supabase project. Follow-up migrations harden the revision RPC, remove its `SECURITY DEFINER` privilege boundary, and optimize owner-scoped RLS policies. See `docs/SUPABASE_STUDIO_DEPLOYMENT_RU.md` for the verified deployment state. The queue uses Postgres row locks with `FOR UPDATE SKIP LOCKED`, expiring leases, fencing tokens, automatic heartbeats, bounded retries and terminal results. MCP exposes enqueue/status/cancel tools. `services/render-worker/distributedQueue.mjs` supports independent worker replicas and bounded parallel polling; `distributedRenderer.mjs` downloads owner-scoped PNG frames, validates dimensions and limits, encodes MP4 with FFmpeg, hashes it and uploads the result. Large outputs use sequential TUS chunks. A separate `Dockerfile.distributed` and `deploy/distributed-render-worker.compose.yml` are provided; scale with (one render per replica by default; budget approximately 7 GiB memory per worker):

```bash
docker compose -f deploy/distributed-render-worker.compose.yml up --build --scale rim-distributed-render-worker=3
```

Before running, upload frames using `createSupabaseProjectTransport(...).uploadRenderFrame(...)` to the private `rim-render-artifacts` bucket under `<owner-uuid>/<project-id>/<scene-id>/<render-id>/frame-000001.png`, then call MCP `distributed_render_enqueue` with matching prefixes and render dimensions. The worker output is `<outputPrefix>/<job-uuid>.mp4`. Set the Supabase global Storage file-size limit to at least the configured bucket limit and ensure TUS uploads are enabled.

The worker and MCP enqueuer use the service-role key only in trusted server-side processes. Because the MCP bearer token is not a Supabase end-user JWT, set `RIM_MCP_CLOUD_OWNER_ID` to the single Supabase user UUID bound to that MCP instance. Enqueue/status/cancel enforce this owner boundary. Do not share one owner-bound MCP instance across unrelated users; a multi-user deployment must map each authenticated MCP caller to a verified Supabase user identity. This execution path is deployable but is not live until migrations, secrets, bucket limits, frame uploads, worker replicas and the MCP endpoint are configured. Register the deployed MCP endpoint with ChatGPT separately. The existing local-disk FFmpeg HTTP worker remains supported.

## Incremental AI drawing and frame editing\n\nThe full Node MCP exposes `studio_create_layer`, `studio_create_drawing_object`, `studio_update_drawing_object` and `studio_upsert_object_keyframe`. These operations target one scene/layer/object, require the latest project SHA-256, reject locked layers, validate geometry and resource limits, snapshot the prior project revision, and preserve unrelated objects and neighboring keyframes. Replacing an existing object keyframe requires the explicit `replaceExisting=true` flag. The public Cloudflare analysis-only endpoint does not expose these mutation tools.\n\n## Multi-stage AI task execution

`services/mcp-server/taskOrchestrator.mjs` persists task stages atomically and enforces ordered transitions, optimistic revisions, retryable failed stages, bounded metadata/results and cancellation. MCP exposes task creation, status, stage start/completion/failure/cancellation so a connected agent can resume a production workflow after a process restart. The task store is durable for one MCP instance; it is not a cross-instance distributed task database. Task execution remains orchestrated by the MCP client and does not autonomously generate creative assets without an attached model/tool runtime.

## Verification

```bash
npm run test:quality
npm run test:cloud
npm run test:tasks
npm run test:distributed-queue
npm run test:all
npm run typecheck
npm run build
```

Before production rollout: deploy both SQL migrations, configure owner-scoped credentials, set the global Storage upload limit, deploy the private buckets and worker replicas, register the MCP HTTPS endpoint with ChatGPT, and run a multi-worker lease-expiry, cancellation and restore drill.
