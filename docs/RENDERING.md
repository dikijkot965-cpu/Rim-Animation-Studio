# Rendering pipeline

## Browser export

The browser audio path uses exportSceneAudioWav and OfflineAudioContext at 44.1 kHz stereo. It routes clips through per-track gain/pan automation and the browser effects chain (EQ, compressor, delay and reverb), then writes PCM16 WAV for video muxing.

## Distributed project MP4

For renderMode: project, the worker validates and renders the immutable .rimanim snapshot, then calls renderSceneAudioWavNode for active scene audio clips. The mixer produces stereo PCM16 WAV at 44.1 kHz. FFmpeg receives the rendered PNG sequence and audio.wav, maps video and audio streams, and encodes AAC at 192 kbit/s.

Node-side mixing applies:
- Clip and track gain.
- Clip pan plus track pan automation.
- Track gain automation.
- Clip mute and track mute/solo, including browser-compatible muted-solo semantics.
- Frame-based linear fades.
- Source trim and timeline placement.
- Per-track low/mid/high EQ using RBJ biquad filters.
- Per-track compression, feedback delay and bounded stereo room reverb.
- Master dynamics compression.

The Node renderer pads the mix to the complete scene duration, matching the browser OfflineAudioContext timeline. Scenes with no active audio clips remain video-only. The cloud audio mix is bounded to five minutes and 64 MiB; MCP export preflight reports the active audio clip count, track count and expected mix extent.

## Parity and limitations

The browser and Node paths do not yet have sample-identical waveform parity. The Node path now applies the same effect controls, but uses a deterministic Schroeder-style room network instead of the browser's generated ConvolverNode impulse response; compressor detector behavior can also differ from the browser implementation. DSP tests validate bounded, deterministic processing and the worker tests validate WAV structure and routing, but browser-vs-Node perceptual and waveform comparisons are still required before claiming exact parity.

Supported source audio for project clips is registered audio/wav PCM16 mono/stereo at 8–96 kHz. The project asset pipeline retains its existing per-asset and aggregate asset limits.

## Worker deployment requirements

The ephemeral GitHub Actions worker requires repository secrets RIM_STUDIO_SUPABASE_URL and RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY. If either is absent, the workflow records a skip and does not poll the render queue. A persistent Docker Compose deployment instead requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the worker host environment. Never place service-role credentials in project files or chat messages. Updating the source tree or building the image does not by itself deploy a persistent worker.

## Project MP4 audio integration

The distributed project-snapshot worker calls `renderSceneAudioWavNode` when the immutable scene contains WAV clips, writes the bounded stereo PCM16 mix beside the sequential PNG frames, and passes both streams to FFmpeg for H.264/AAC encoding. The returned job metadata includes `audioIncluded`, `audioCodec`, `audioBytes` and `audioDurationSeconds`.

CI validates this path with a real FFmpeg/ffprobe integration test inside `rim-render-worker-distributed:ci`. The test verifies an actual AAC stream, duration and non-silent decoded PCM peak/RMS, not merely the presence of FFmpeg command-line arguments. Browser-vs-Node DSP waveform identity remains unproven: the Node reverb implementation is an approximation of the browser ConvolverNode path, and compressor detector behavior can differ.


## Object transform and image parity

- Drawing-object scale keyframes are signed to support horizontal and vertical mirroring. The absolute scale magnitude is bounded to 0.01–100; zero and near-zero scales are rejected.
- Browser Canvas and Node object evaluators use the same signed-scale contract. A negative scale must preview and export consistently.
- The Pixel-Diff suite includes an embedded 16×16 RGBA PNG with partial alpha, object/layer opacity and a mirrored X transform. The browser harness decodes the fixture's embedded PNG and passes the resulting image map into the production CanvasStage compositor.
- Current drawing-object image decoding is PNG-only in both the CanvasStage and Node headless renderer. JPEG/WebP image decoding remains outside the current parity gate.


## PNG asset decoder integrity

The shared PNG decoder validates every chunk CRC before using its payload, enforces chunk ordering and rejects unknown critical chunks, trailing bytes, malformed palette/transparency tables and non-consecutive IDAT sequences. It applies the PNG RGB `tRNS` transparent-color key when converting 8-bit truecolor images to RGBA. Decode limits remain bounded to 2 MiB compressed input and 2,097,152 output pixels. The browser and Node rendering paths consume the same validated decoded RGBA asset data.


## Cloud render-job artifact response contract

A successful `studio_get_render_job` response includes an account-scoped HTTPS MP4 URL in both the backwards-compatible `download.url` field and the explicit top-level `downloadUrl` field. The response also exposes top-level `sha256`, `checksumAlgorithm: "sha256"` and `audioIncluded` values, plus an `artifact` object containing format, checksum, byte length, dimensions, FPS, frame count and audio codec metadata.

The MCP handler validates the persisted artifact metadata before issuing a downloadable success response. Missing or malformed checksums, missing audio-inclusion metadata, invalid media dimensions/frame metadata or non-HTTPS URLs fail closed. Signed URLs expire after 3,600 seconds; clients should read the job again to obtain a fresh URL rather than persist a signed URL as a permanent artifact identity. The SHA-256 checksum is the durable content identity.
