# Video export and rendering

## Current browser export

The editor can render a complete scene at the project's native width and height and record it as WebM through Canvas 2D + `captureStream()` + `MediaRecorder`. It respects scene layer visibility/opacity, object transforms, object opacity, keyframe interpolation, skeletal rig pose keyframes, scene duration and project FPS. Scene characters render as deterministic vector figures with bone-attached torso, limbs, hands, footwear, head, hair and simple facial marks. Characters can now optionally carry a weighted vector mesh in bind-pose coordinates. Mesh vertices use normalized bone influences and linear-blend skinning; polygons support independent fill, outline, and painter-order layers. Meshes are validated on project import and rendered by the same Character renderer in the editor and WebM export. Characters without a mesh retain the legacy procedural vector figure. The current mesh format is polygon-based: texture atlases, automatic weight painting, vertex-editing UI, corrective shapes, and advanced facial rigs remain future work. Progress is reported frame-by-frame.

The browser renderer is intentionally capped at 3840×2160 and 60 FPS to reduce memory pressure and avoid locking up phones. A 1920×1080 project is supported. Export duration is approximately the scene duration plus browser scheduling/encoding overhead; mobile browsers may throttle background tabs or run out of memory on long scenes.

WebM is not MP4. MediaRecorder codec support varies by browser, so the exporter selects VP9, VP8 or the browser's WebM default. When a scene contains WAV voiceover clips, browser export mixes them into an Opus audio track and respects clip placement, mute, gain, fade-in and fade-out. Browser support for WebM audio codecs varies; export fails with an explicit error rather than silently dropping audio when no supported audio codec is available.

## Current MP4 worker and production architecture

A separate Node.js + FFmpeg worker MVP now exists under `services/render-worker/`. It accepts ordered PNG frame uploads and returns an MP4. It does not yet render `.rimanim` projects itself. For the complete production pipeline, extend this service or add a project renderer; do not run FFmpeg inside Cloudflare Workers:

1. API authenticates the user and checks project/asset permissions.
2. API creates an idempotent render job with immutable project revision, output profile, frame range and status.
3. Assets are fetched from private object storage using short-lived signed URLs.
4. A container/VM worker runs the same deterministic frame renderer and FFmpeg to encode MP4/H.264 (and optional AAC audio).
5. Worker checkpoints progress and uploads the finished artifact to private object storage.
6. Client polls/subscribes to job status and receives a signed download URL.

Cloudflare can host the API, job metadata and lightweight coordination. Supabase can provide authentication and relational metadata; R2-compatible object storage can hold large binary assets. The render worker needs CPU/RAM/disk limits, job timeouts, concurrency limits, retries, cancellation, checksums and cleanup policy.

## Acceptance tests for production

- 1920×1080, 24 FPS and 30 FPS output profiles.
- Frame count and duration match the selected scene range.
- Stable output for repeated renders of the same immutable project revision.
- Correct layer visibility/opacity, transforms, keyframes and background.
- Cancellation and retry do not publish partial artifacts as completed files.
- Large uploads use resumable multipart transfer and verify content hashes.
- Private assets and render outputs are inaccessible without authorization.
- Browser export and server export produce visually equivalent representative frames.
