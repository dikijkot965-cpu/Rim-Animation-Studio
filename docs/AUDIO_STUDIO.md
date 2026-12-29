# RIM Studio Audio Studio

RIM Studio Audio Studio is a local, non-destructive audio workflow integrated with the scene timeline. WAV assets are stored once in the project asset registry; timeline clips reference those assets and hold independent edit decisions.

## Implemented workflow

- **Russian voiceover:** Piper VITS with ONNX Runtime Web remains available offline in the browser. The local MCP Render Worker additionally supports authenticated server-side Piper CLI synthesis for dialogue creation; its voice models are cached in the worker's TTS data directory.
- **Estimated viseme generation:** Piper phoneme IDs are mapped to eight mouth-shape classes and distributed across measured audio-segment durations. The voiceover panel inserts these keyframes on the selected scene character alongside the WAV clip; this is explicitly estimated timing, not forced alignment. Generated tracks are capped at 1,000 keys by sampling across the complete speech interval (preserving late phonemes and terminal rest), and duplicate key IDs are rejected during merge.
- **Character voice profiles:** Character DNA can persist a preferred Russian Piper voice. The voiceover panel selects that profile by default for the selected character while still allowing a per-line override.
- **Manual viseme correction:** the rig inspector can add, move and delete mouth-shape keys at the current frame, with nearby keys available for quick navigation.
- **Audio import:** supported browser-decodable audio files are decoded and normalized to project WAV assets.
- **Waveform overview:** PCM WAV metadata is parsed by RIFF chunks; peak envelopes include all supported channels. Invalid metadata does not crash the panel.
- **Non-destructive clip editing:** timeline placement, source in-point, duration, split, duplicate, remove, gain, stereo pan, mute and linear fade-in/fade-out.
- **Dialogue blocks:** MCP can atomically attach an existing PCM16 WAV, infer its duration, create a dialogue clip and optionally generate transcript-guided viseme keys linked to that clip. Both local and remote MCP expose `studio_audio_synthesize_voiceover` through the authenticated Render Worker, avoiding base64 audio in tool arguments. The local MCP retains `studio_audio_generate_dialogue_block` as a backward-compatible alias.
- **Dialogue-driven music ducking:** select a dialogue bus on any target bus, choose duck depth from −36 to −3 dB, and generate attack/release automation from audible clip intervals. Overlapping dialogue is unioned; muted/solo-excluded buses are rejected; an existing automation lane requires explicit replacement confirmation.
- **Clip-linked lip-sync:** generated mouth keyframes carry their owning audio clip ID. Moving, source-trimming, shortening, splitting, duplicating or deleting a voiceover keeps its generated mouth track synchronized; manual and MCP-authored keys remain unlinked and are not moved implicitly.
- **Mixer buses:** up to 16 named tracks with gain, pan, mute, solo and clip routing.
- **Track automation:** frame-based gain and pan keyframes with linear interpolation, visual curves and playhead-aware scheduling.
- **Track effects rack:** three-band EQ (low shelf, parametric mid and high shelf), compressor, feedback delay and algorithmic stereo reverb. Effects are normalized and applied to the routed track bus in offline mixdown.
- **Stem export:** each named track can be exported independently while respecting clip mute and track mute.
- **Scene mixdown:** offline stereo 44.1 kHz PCM16 WAV with source trim, routing, clip gain/pan/fades, track automation, track effects and master dynamics compression.
- **Video audio:** browser WebM export schedules scene audio; the MP4 worker accepts a validated PCM WAV mix and muxes audio into H.264/AAC output.

## Data and compatibility

AudioClip references an audio asset and stores timeline start, duration, optional source start, gain, pan, mute and fade lengths. AudioTrack stores its name, gain, pan, mute/solo state, optional gain/pan automation and optional effects settings.

New clip and track properties are optional where legacy projects need defaults. The project schema validates unique IDs, scene bounds, source-frame bounds, automation keyframes, track references and effect parameter ranges. Neutral effects defaults preserve legacy audio behavior.

## Signal flow

For each routed clip, the offline renderer decodes its WAV asset, applies source trim, schedules clip pan and fades, then applies track gain/pan automation and sends the signal through the track effects bus. Track buses feed the master dynamics compressor, which feeds the stereo PCM16 encoder.

The effects rack is currently an offline-mixdown feature. Real-time preview schedules clip and mixer automation but does not yet monitor the track EQ/compressor/delay/reverb rack live. The algorithmic reverb is generated locally and does not download impulse-response assets.

## Export and resource limits

- Mixdown output: 44.1 kHz, stereo, signed PCM16 WAV.
- Local offline mixdown is limited to five minutes to bound browser memory use.
- The MP4 audio path uses the same WAV mixdown and inherits that five-minute limit.
- WebM output depends on browser MediaRecorder and Opus support.
- The audio asset limits are inherited from the project asset registry (2 MiB per asset and 9 MiB total embedded assets); long recordings may therefore need to be split or stored externally in a future storage workflow.

## Not yet a full DAW

The current system is a functional integrated voiceover, clip editor, mixer and offline effects/mixdown workflow, but it is not equivalent to a dedicated DAW. Remaining audio milestones include live effect monitoring, sample-accurate waveform editing, non-linear automation curves, clip crossfades, streaming/worker-side audio rendering beyond the browser mixdown limit, dialogue transcription, forced phoneme alignment, additional voice profiles and perceptual browser regression tests.

## Verification

- `npm run test:audio-voiceover`: project schema, WAV metadata, speech segmentation and routing contracts.
- `npm run test:audio-automation`: automation interpolation and playhead scheduling.
- `npm run test:audio-effects`: effect normalization and offline Web Audio graph topology.
- `npm run test:all`: includes all three audio-focused suites and syntax checks.

Unit tests with a fake Web Audio graph validate deterministic node wiring and parameter bounds. They do not replace real browser playback, device-performance checks or listening tests.

## Russian voice profiles and MCP

The local Piper voiceover engine now exposes four independently cached Russian medium profiles: Ruslan, Irina, Dmitri and Denis. The model and matching JSON config are downloaded on demand from the MIT-licensed Piper voice collection; only the currently selected ONNX session stays loaded in memory, while downloaded model files remain in IndexedDB for later offline use. The UI offers voice selection, speech-rate control, preview, WAV download and project insertion. Switching voices releases the previous inference session before loading the next one.

The remote MCP exposes:
- `studio_audio_voiceover_status` — exact runtime boundary and available profiles.
- `studio_audio_read_timeline` — clips, asset metadata, routing, fades, automation and mixer state.
- `studio_audio_create_track`, `studio_audio_update_track`, `studio_audio_delete_track`.
- `studio_audio_create_clip`, `studio_audio_update_clip`, `studio_audio_delete_clip`.
- `studio_audio_batch_update_clips` — up to 128 bounded clip edits in one revision.
- `studio_audio_attach_voiceover` — atomically register an already-generated WAV and place its clip, retaining the chosen voice ID and text metadata.
- `studio_audio_read_lipsync`, `studio_audio_set_lipsync` and `studio_audio_align_lipsync_from_transcript` — inspect, replace or transcript-guide the character mouth track.
- `studio_set_character_mouth_keyframes` — replace up to 1,000 validated viseme keys directly, with scene-frame bounds.

The local MCP server now exposes the same audio tool family as the remote endpoint; both use revision-guarded project mutations.

**Important boundary:** Piper inference is still executed in the Studio browser. Remote MCP cannot reach into a browser tab and start that local ONNX session. MCP can import a generated WAV, edit its timeline, route it through the mixer and include it in server MP4 rendering; it does not pretend that browser-only TTS is remotely callable.

## Cloud MP4 audio

The distributed Node.js render worker now creates a deterministic stereo PCM16 mix from the immutable project snapshot before FFmpeg encoding. The output frame count is rounded to the nearest integer 44.1 kHz sample using the same frame-derived duration rule as the FFmpeg AAC trim, preventing a one-sample discrepancy at non-integral frame/sample ratios. Audio muxes use the common `-t` duration cap rather than FFmpeg's `-frames:v` output stop, which can truncate the AAC stream before its filter drains on FFmpeg 5.1; the finite image sequence still yields the exact project frame count. It applies clip/track gain, pan, mute/solo, gain/pan automation and linear fades, then muxes AAC audio into the MP4. The worker caps the mix at five minutes and 64 MiB to stay within its bounded audio budget. A scene without active audio clips remains a video-only render.

The Node mixdown is covered by a separate deterministic PCM test suite. It is not a browser listening test and does not establish exact waveform parity with the OfflineAudioContext export.

## Node/FFmpeg audio DSP parity

The cloud Node renderer now mixes each routed track independently and applies the same effect controls as the browser offline mixdown: low/mid/high EQ, track compression, feedback delay, stereo room reverb, and master dynamics compression. The Node biquad filters use RBJ cookbook coefficients. The server reverb uses a bounded Schroeder delay network; it is intentionally not claimed to be sample-identical to the browser's generated ConvolverNode impulse response. Browser/Node perceptual and waveform comparison is still required before claiming exact DSP parity. The Node mixdown duration now follows the complete scene duration, matching the browser OfflineAudioContext timeline rather than truncating trailing silence at the last clip.
