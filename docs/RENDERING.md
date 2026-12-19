# Rendering pipeline

## Browser export

The browser audio path uses exportSceneAudioWav and OfflineAudioContext at 44.1 kHz stereo. It routes clips through per-track gain/pan automation and the browser effects chain (EQ, compressor, delay and reverb), then writes PCM16 WAV for video muxing.

## Distributed project MP4

For renderMode: project, the worker validates and renders the immutable .rimanim snapshot, then calls renderSceneAudioWavNode for active scene audio clips. The mixer produces stereo PCM16 WAV at 44.1 kHz. FFmpeg receives the rendered PNG sequence and audio.wav, maps video and audio streams, and encodes AAC at 192 kbit/s.

Node-side mixing currently applies:
- Clip and track gain.
- Clip pan plus track pan automation.
- Track gain automation.
- Clip mute and track mute/solo.
- Solo semantics match the browser export selector: the presence of any soloed bus suppresses non-solo buses even when that soloed bus is muted; the muted solo bus itself remains silent.
- Frame-based linear fades.
- Source trim and timeline placement.

The Node renderer stops the WAV at the last audible source sample rather than padding it to the full scene duration. Scenes with no active audio clips remain video-only. The cloud audio mix is bounded to five minutes and 64 MiB; MCP export preflight reports the active audio clip count, track count and expected mix extent.

## Parity and limitations

The browser and Node paths do not yet have waveform-level parity. In particular, the Node renderer does not currently apply the browser EQ/compressor/delay/reverb rack. The worker's deterministic PCM tests validate WAV structure, routing, pan, automation, fades, mute/solo and quota behavior; they do not prove subjective listening equivalence.

Supported source audio for project clips is registered audio/wav PCM16 mono/stereo at 8–96 kHz. The project asset pipeline retains its existing per-asset and aggregate asset limits.

## Worker deployment requirements

The ephemeral GitHub Actions worker requires repository secrets RIM_STUDIO_SUPABASE_URL and RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY. If either is absent, the workflow records a skip and does not poll the render queue. A persistent Docker Compose deployment instead requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the worker host environment. Never place service-role credentials in project files or chat messages. Updating the source tree or building the image does not by itself deploy a persistent worker.
