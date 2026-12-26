# RIM Render Workers

RIM has two distinct Node.js render-worker modes. They share the FFmpeg argument builder but have different job and storage models. Video encoding stays outside Cloudflare Workers because it is CPU-, memory-, and disk-intensive.

## 1. Local authenticated render API

`services/render-worker/server.mjs` accepts PNG frames from a trusted client, persists job metadata and frame files on a mounted volume, and encodes MP4/H.264 with a fixed FFmpeg argument vector (no shell interpolation).

- `/healthz` is public and contains no user data; all `/v1/*` routes require `Authorization: Bearer $RIM_RENDER_TOKEN`.
- Frames must arrive in sequence, match the declared dimensions, and respect per-frame and per-job byte limits.
- Repeated frame uploads are accepted only when their SHA-256 and byte size match the stored frame.
- Upload, completion and deletion mutations are serialized per job and re-read persisted state after acquiring the lock.
- The service limits active jobs, disk reservations, output size and encoding time.

This mode is an authenticated single-service API, not a multi-tenant identity boundary. The shared bearer token is suitable only behind a private API gateway during early integration. Do not expose it directly to the public internet or treat it as user-level authorization.

## 2. Durable distributed render queue

The distributed path consists of:

- `supabase/migrations/20261208135954_distributed_render_queue.sql`: durable queue, lease-token-fenced RPCs and restricted service-role execution.
- `services/render-worker/distributedQueue.mjs`: enqueue, claim, heartbeat, finish, fail, owner-scoped status/cancel, lease recovery and bounded worker pool.
- `services/render-worker/distributedRenderer.mjs`: bounded PNG download, PNG header/dimension validation, FFmpeg encoding, checksum generation and MP4 upload.
- `services/render-worker/supabaseObjectStorage.mjs`: authenticated private-bucket transfer with byte limits, path validation, bounded TUS chunks and same-origin upload URL enforcement.
- `services/render-worker/distributedRenderer.test.mjs`, `distributedQueue.test.mjs` and `supabaseObjectStorage.test.mjs`: queue, worker, storage, cancellation and recovery tests.

Workers use a Supabase service-role credential. It must remain in the worker's secret environment and must never be embedded in the browser bundle. The queue table has RLS enabled and grants no table access to `anon` or `authenticated`; its privileged RPCs are executable only by `service_role`. The MCP server scopes distributed status and cancellation to its configured `RIM_MCP_CLOUD_OWNER_ID`. A deployment serving multiple independent users must provide a correctly authenticated owner context per request rather than sharing one static owner identity.

### Lease and retry contract

1. A worker claims one queued or expired job through `rim_claim_render_job`. PostgreSQL assigns a fresh UUID lease token and bounded expiry.
2. Heartbeats extend only the current, unexpired lease. Every finish/fail operation is fenced by both job ID and lease token.
3. A lost lease aborts the active render. A stale worker cannot mark a newer attempt complete.
4. Failed attempts are requeued until `max_attempts` is reached. Exhausted leases become terminal failures.
5. Cancellation invalidates the lease. The active worker observes cancellation through heartbeat failure and aborts its render.

### Encoder cancellation and artifact isolation

The FFmpeg child receives `SIGTERM` first. If it does not exit within the configured grace period, the worker escalates to `SIGKILL`. The escalation timer is cleared when the child closes or the caller releases the handler; a naturally exited child is not signalled again.

Every distributed attempt writes to a private temporary workspace and an object-storage MP4 path containing both the job ID and lease token. Concurrent or stale workers therefore cannot collide in local frame files or overwrite the output of a newer attempt. If the final lease heartbeat or lease-fenced queue completion rejects publication, the worker removes the uncommitted attempt artifact where possible. If cleanup itself fails, the artifact path is carried into the failure hook for a second cleanup attempt. A result is retained when the queue confirms that the job already succeeded.

### Source-frame cleanup and recovery

Source PNG frames are retained until the job reaches a terminal state. After success, failure or cancellation, the worker deletes only the exact validated owner/project/scene frame sequence and then persists `source_frames_cleaned_at`. If a process crashes between deletion and marker persistence, deletion is safely retried. Startup recovery scans a bounded number of terminal jobs whose cleanup marker is still null. Cleanup failure never rolls back a completed render or marks source frames as cleaned prematurely.

The artifact bucket must be private. The current bucket policy restricts MIME types to `image/png` and `video/mp4`; owner-prefix policies must remain enabled for user-facing access. Workers use the service role only for their trusted backend operations.

## Configuration and deployment

The distributed worker requires:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `FFMPEG_PATH` (optional; defaults to `ffmpeg`)
- `RIM_DISTRIBUTED_WORKER_ID` (optional; a random worker ID is generated)
- `RIM_RENDER_LEASE_SECONDS` (15–600; default 90)
- `RIM_DISTRIBUTED_CONCURRENCY` (1–32)
- `RIM_DISTRIBUTED_MAX_RUNTIME_MS` (optional bounded runtime)
- `RIM_DISTRIBUTED_IDLE_TIMEOUT_MS` (optional idle shutdown)
- `RIM_WORKER_HEALTH_PORT` (default 8789)
- `RIM_RENDER_ARTIFACT_BUCKET` (default `rim-render-artifacts`)

Run locally with:

```bash
npm ci
npm run test:distributed-queue
npm run worker:distributed
```

For container deployment, use `deploy/distributed-render-worker.compose.yml` and keep secrets outside source control. Configure HTTPS for public entry points, firewall rules, secret rotation, disk/CPU monitoring, queue-age alerts and a durable private storage bucket before production use.

## Verification

The CI suite runs the worker and queue tests as part of `npm run test:all`, then typechecks/builds the Studio, validates worker/MCP container images, and exercises the containerized MCP-to-FFmpeg render path. Passing unit/integration tests do not by themselves prove a multi-user production deployment: that additionally requires live Supabase policies, authenticated per-user owner context, storage lifecycle monitoring and operational load testing.


## Completed artifact contract

A completed local render job exposes an authenticated artifact manifest from `GET /v1/jobs/:id` and `GET /v1/jobs`:

- `downloadUrl`: relative `/v1/jobs/:id/output` URL only after successful encoding; otherwise `null`.
- `outputSha256` and `checksumAlgorithm: "sha256"`: the persisted checksum of the final MP4.
- `audioIncluded`: `true` only when the job completed with a validated WAV uploaded and muxed; a requested audio stream or an uploaded-but-failed job is not reported as included.
- The MP4 response repeats the manifest in `x-rim-output-sha256` and `x-rim-audio-included` headers.

The URL is relative at the worker API boundary and requires the same bearer authorization as every other `/v1/*` route. Local MCP resolves it to an absolute worker URL and explicitly marks `downloadRequiresBearerToken: true`; it never embeds the bearer token in the URL. The MCP download operation verifies both response metadata and the downloaded file SHA-256 before atomically publishing the local artifact. If any check fails, the temporary file is removed and the output is not presented as complete.

Audio truth is intentionally conservative: the current headless local MCP render path does not upload a WAV mix, so its result reports `audioIncluded: false`. Browser MP4 exports may include audio when the project has active audio clips and the validated WAV mix has been accepted by the worker.
