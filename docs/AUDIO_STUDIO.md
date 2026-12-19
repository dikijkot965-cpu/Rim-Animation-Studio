# RIM Studio Audio Studio

The Audio Studio is a local, non-destructive audio workflow inside RIM Animation Studio. Audio assets remain separate from timeline clips: a single WAV resource can be split into multiple clip instances without copying the underlying audio payload.

## Current editing capabilities

- **Offline Russian voiceover:** Piper runs in the browser after its runtime and voice model have been cached. Speech synthesis does not require a paid API or a server-side synthesis service.
- **PCM WAV assets:** generated voiceovers are stored as project assets and referenced by scene clips.
- **Waveform overview:** the voiceover library computes a compact peak envelope from the PCM payload for visual inspection.
- **Non-destructive source trim:** each clip stores a source start frame and a timeline duration. Changing either value does not rewrite the WAV asset.
- **Timeline editing:** audio clips can be moved on the scene timeline, split at the playhead, duplicated after the source clip, or removed without deleting the source asset.
- **Multi-track mixer:** up to 16 named audio buses with independent gain, pan, mute and solo; clips can be routed between buses.
- **Track automation:** editable frame-based gain and pan keyframes, visual curves, linear interpolation, live Web Audio scheduling and matching WAV/WebM/MP4 mixdown.
- **Clip mixer:** per-clip gain, stereo pan, mute, fade-in and fade-out.
- **Real-time preview:** playback schedules clips against the scene playhead and applies source offsets, gain, pan and fades through Web Audio.
- **WebM video export:** active scene clips are mixed into an Opus audio track with their clip timing and mixer settings.
- **Offline stereo mixdown:** the Audio Studio can render a complete scene mix to 44.1 kHz, stereo, 16-bit PCM WAV. A master dynamics compressor is applied to control peaks.

## Audio clip model

AudioClip is a reference to a WAV asset plus a non-destructive edit decision:

- `startFrame`: timeline position, 1-based.
- `durationFrames`: clip duration on the timeline.
- `sourceStartFrame`: source in-point, 1-based; defaults to 1 for legacy projects.
- `gain`: linear clip gain from 0 to 2.
- `pan`: stereo position from -1 (left) to +1 (right); defaults to centre.
- `muted`: clip mute state.
- `fadeInFrames` / `fadeOutFrames`: linear envelope durations in scene frames.

Validation prevents invalid pan values, source ranges outside the supported frame budget, and fades whose combined duration exceeds the clip. Local and remote MCP project schemas are kept in sync. Optional properties preserve compatibility with older .rimanim projects.

## Mixdown details and limits

The offline renderer decodes each referenced WAV asset, schedules its source in scene time, applies source trimming, pan, gain and fade automation, sums all active clips through a master dynamics compressor, then writes stereo PCM16 WAV. It does not alter project assets.

For browser memory safety, local mixdown is limited to five minutes at 44.1 kHz stereo. Longer scenes should be split into shorter sections or rendered through a future streaming/server audio pipeline. WebM export remains subject to browser MediaRecorder and Opus support. The FFmpeg MP4 worker now accepts a validated PCM WAV mix, requires it when a job declares audio, and muxes it into H.264/AAC MP4. MP4 audio rendering uses the same offline mixdown path and therefore shares its five-minute browser-memory limit.

## Deliberate next-stage work

The current implementation is a substantial clip editor and mixdown path, not yet a full DAW. The next production layer should add:
- independent named audio tracks and track buses;
- track-level mute, solo, gain and pan;
- clip crossfades and editable automation curves;
- waveform zoom and sample-accurate trim handles;
- noise reduction, EQ, reverb and other effect chains;
- dialogue transcription, phoneme timing and character lip-sync;
- streaming audio render and audio muxing in MP4 export;
- browser-level audio regression tests and perceptual render checks.
