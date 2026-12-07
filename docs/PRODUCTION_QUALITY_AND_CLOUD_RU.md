# Production quality, cloud storage and distributed execution

## Continuity and image quality analysis

`src/quality/continuityAnalyzer.mjs` provides deterministic analysis over decoded RGBA frame buffers. It computes sampled luminance deltas, possible flicker transitions, exposure clipping, low-variance frames, identity/wardrobe signature drift and landmark velocity/acceleration anomalies. Input bounds are explicit (300 frames and 8,294,400 pixels per frame by default). The caller must decode frames and provide stable character/clothing signatures; the analyzer does not claim semantic identity recognition from raw pixels.

The report includes confidence labels and limitations. A large frame difference is only a possible flicker because cuts and camera motion can be intentional. Technical image statistics are not a substitute for human artistic judgment.

`planMinimalRepairs` emits revision-bound, approval-required proposals scoped to one character/frame or one transition. It never edits the project. The caller must apply an approved patch using the project's normal optimistic-concurrency write path and then rerun QC.

## Backups

`src/storage/backupManifest.mjs` creates and verifies SHA-256 manifests for the project and every relative-path asset. It rejects traversal, duplicate paths, missing assets, modified bytes and unlisted files. Use Web Crypto so the same code can run in browsers and Node 20+. A manifest verifies integrity; it is not itself a backup destination. Store at least one copy outside the device and test restores periodically.

## Cloud synchronization boundary

`src/storage/cloudProjectSync.mjs` is a revision-aware client contract with an injected authenticated transport. It refuses last-write-wins overwrites and validates returned checksums. A production transport must enforce user/project ownership server-side, use private object storage, atomically compare-and-swap metadata revisions, issue short-lived signed URLs, and implement resumable multipart transfer for large media. This repository snapshot does not contain cloud credentials, a deployed storage bucket, or a configured production transport; therefore cross-device sync is not advertised as live.

## Distributed render queue

Apply `supabase/migrations/202612070001_distributed_render_queue.sql` to the target Supabase project. The queue uses Postgres row locks with `FOR UPDATE SKIP LOCKED`, expiring leases, fencing tokens, heartbeats, bounded retries and terminal results. `services/render-worker/distributedQueue.mjs` is the authenticated worker RPC adapter and `runClaimedJob` enforces lease-fenced completion.

The queue schema and adapter are deployable building blocks, not proof that multiple render workers are already connected. Multi-host frame execution additionally requires shared immutable frame/object storage and a worker handler that reads only authorized object references. The existing local-disk FFmpeg HTTP worker remains supported and must not be mistaken for a distributed multi-replica scheduler.

## Multi-stage AI task execution

`services/mcp-server/taskOrchestrator.mjs` persists task stages atomically and enforces ordered transitions, optimistic revisions, retryable failed stages, bounded metadata/results and cancellation. MCP exposes task creation, status, stage start/completion/failure/cancellation so a connected agent can resume a production workflow after a process restart. Task execution remains orchestrated by the MCP client; it does not autonomously generate creative assets without an attached model/tool runtime.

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

Before public cloud rollout: deploy the SQL migration, configure separate service-role secrets only on trusted workers, deploy private object storage and a revision-CAS API, configure MCP HTTPS and origin/token policy, then run a multi-worker lease-expiry and restore drill.
