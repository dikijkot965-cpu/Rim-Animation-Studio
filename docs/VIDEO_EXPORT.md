# Video export and rendering

## Current browser export

The editor can render a complete scene at the project's native width and height and record it as WebM through Canvas 2D + `captureStream()` + `MediaRecorder`. It respects scene layer visibility/opacity, object transforms, object opacity, keyframe interpolation, skeletal rig pose keyframes, scene duration and project FPS. Scene characters render as deterministic vector figures with bone-attached torso, limbs, hands, footwear, head, hair and simple facial marks. Characters can now optionally carry a weighted vector mesh in bind-pose coordinates. Mesh vertices use normalized bone influences and linear-blend skinning; polygons support independent fill, outline, and painter-order layers. Meshes are validated on project import and rendered by the same Character renderer in the editor and WebM export. Characters without a mesh retain the legacy procedural vector figure. The current mesh format is polygon-based: texture atlases, automatic weight painting, vertex-editing UI, corrective shapes, and advanced facial rigs remain future work. Progress is reported frame-by-frame.

The browser renderer is intentionally capped at 3840×2160 and 60 FPS to reduce memory pressure and avoid locking up phones. A 1920×1080 project is supported. Export duration is approximately the scene duration plus browser scheduling/encoding overhead; mobile browsers may throttle background tabs or run out of memory on long scenes.

WebM is not MP4. MediaRecorder codec support varies by browser, so the exporter selects VP9, VP8 or the browser's WebM default. When a scene contains WAV voiceover clips, browser export mixes them into an Opus audio track and respects clip placement, mute, gain, fade-in and fade-out. Browser support for WebM audio codecs varies; export fails with an explicit error rather than silently dropping audio when no supported audio codec is available.

## Versioned render takes

Every successful MCP MP4 render is recorded as a new immutable take. The output filename contains a monotonically increasing take number and, for partial exports, the inclusive source frame range. A per-scene in-process lock prevents concurrent render requests from selecting the same take number. The manifest is written atomically to `.rim-renders/<project>/<scene>.takes.json`; each record includes dimensions, FPS, range, audio inclusion, byte size and SHA-256. `studio_list_render_takes` reads the manifest without modifying the project. Existing takes are never overwritten; orphaned files from an interrupted manifest write are skipped when allocating the next number.

## MCP headless MP4 range rendering

`studio_render_scene_to_mp4` accepts optional one-based inclusive `fromFrame` and `toFrame` values. Omitted values render the full scene. The renderer evaluates each selected source frame at its original absolute scene frame, but numbers the uploaded Worker sequence from 1 so the MP4 has no gaps. A partial artifact is saved under a range-specific filename (`scene-f00024-f00072.mp4`); it never overwrites the full-scene export. The matching project audio is mixed once for the complete scene, then sliced at the same frame interval to preserve track automation, fades and effect tails. The Worker receives an explicit `hasAudio` flag, and the final response reports the selected range, exact frame count, checksum and audio inclusion.

Frame ranges must be ordered and remain within the scene duration. Audio slicing accepts only the canonical stereo PCM16/44.1 kHz mix and permits at most one zero-padded sample at the final frame/sample rounding boundary. This keeps FFmpeg's frame-derived audio duration exact without silently accepting malformed WAV data.

## Current MP4 worker and production architecture

The repository has two distinct render paths; do not confuse a local/container smoke test with the separately deployed production queue.

### Immutable project-snapshot render

`services/render-worker/distributedRenderer.mjs` supports `renderMode: "project"`:

1. The queue supplies an immutable `.rimanim` snapshot, its SHA-256, owner/project/scene identity and a bounded output profile.
2. The worker verifies the snapshot hash, parses it with the shared project schema and checks that scene identity, dimensions, FPS and frame count match the queued job.
3. It renders frames sequentially through `renderSceneFramePng`; it does not hold a full animation's raw frames in memory.
4. When the scene has WAV clips, `renderSceneAudioWavNode` produces a bounded stereo PCM16 44.1 kHz mix whose sample count is `round((frameCount / fps) × 44100)`, matching the encoder's exact integer trim target.
5. FFmpeg encodes H.264 video and AAC audio directly from that canonical PCM stream. The AAC filter pads the canonical 44.1 kHz PCM stream, trims by the exact integer sample count derived from `frameCount / fps` (rather than a floating-point duration comparison), normalizes PTS and caps the mux with the same frame-derived duration. Audio jobs intentionally use `-t` as the shared video/audio output cap instead of `-frames:v`: FFmpeg 5.1 can stop muxing before the AAC filter drains when the video frame counter terminates the output. The image sequence is already finite and contains exactly the requested frame count; the acceptance test now verifies that every video frame remains present. Silent renders retain the explicit `-frames:v` limit. The worker deliberately avoids asynchronous timestamp resampling on this already timestamp-aligned WAV. The CI acceptance test probes the AAC stream and decodes it back to PCM, checking both total duration and signal energy in the final 0.5 seconds before the worker output can be accepted. It then uploads a private immutable MP4 artifact and reports `audioIncluded`, codec, byte count and duration metadata.

The worker also retains a separate uploaded-PNG-frame compatibility mode. That mode has no project snapshot from which to derive audio and remains video-only unless a future explicit audio input contract is added.

### Production activation boundary

The Supabase-backed queue, lease/heartbeat fencing, bounded retries, cancellation, immutable artifacts and cleanup/recovery logic exist in source. The scheduled GitHub Actions worker is an ephemeral batch worker, not a continuously running service. Production processing still requires the server-only `RIM_STUDIO_SUPABASE_URL` and `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY` repository secrets, or a persistent Docker Compose worker with equivalent server-side credentials. A green workflow that skips its credential gate is not evidence that a render was processed.

### Audio acceptance

The build workflow runs `scripts/test-project-mp4-audio.mjs` inside the distributed worker image. It adds a deterministic PCM WAV asset to the canonical five-second `.rimanim` fixture, executes the immutable project-snapshot renderer with real FFmpeg, then uses `ffprobe` to require H.264 video and a stereo AAC stream with the expected duration, decodes the AAC back to PCM, and rejects silent/near-empty audio using peak and RMS checks. This verifies the actual project-to-MP4 audio path in CI; it does not prove that the separately deployed production worker has credentials or has completed a real user's job.

## Acceptance tests for production

- 1920×1080, 24 FPS and 30 FPS output profiles.
- Frame count and duration match the selected scene range.
- Stable output for repeated renders of the same immutable project revision.
- Correct layer visibility/opacity, transforms, keyframes and background.
- Cancellation and retry do not publish partial artifacts as completed files.
- Large uploads use resumable multipart transfer and verify content hashes.
- Private assets and render outputs are inaccessible without authorization.
- Browser export and server export produce visually equivalent representative frames.
