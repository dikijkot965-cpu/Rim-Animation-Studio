# Voiceover subsystem

## Current implementation

RIM Studio voiceover is a local browser-side Piper TTS workflow. The current shipped voice profile is Russian `ru_RU-ruslan-medium`; inference runs through ONNX Runtime Web (WASM), with phonemization through the Piper WASM runtime.

The first use requires a network connection to retrieve the model and runtime assets. Downloaded assets are cached in IndexedDB. Once the required assets are cached, speech synthesis itself runs locally and does not send the entered script to a hosted speech API.

## Synthesis pipeline

1. Validate the script (1–1,200 characters).
2. Load or initialize the cached Piper runtime.
3. Load or download the Russian model and its matching JSON configuration.
4. Normalize text to Unicode NFC and split it into sentence/paragraph segments capped at 220 Unicode code points per phonemizer input.
5. Phonemize and synthesize each segment on-device.
6. Insert a 260 ms pause after sentence-ending punctuation and a 420 ms pause at paragraph boundaries. The final segment receives no trailing pause.
7. Assemble mono PCM 16-bit WAV at the sample rate declared by the model.
8. Enforce the 2 MiB embedded-audio-asset limit.

The UI generates a preview first. The user can listen to it or download the WAV before explicitly adding it to the active scene at the current playhead frame. A preview is marked as inserted after a successful add to prevent accidental duplicate insertion.

## Runtime asset handling

- Assets are cached in IndexedDB under the `rim-studio-offline-tts` database.
- Downloads are streamed so the UI can report received bytes and percentage when the server provides a content length.
- Each runtime asset is limited to 128 MiB.
- The Russian ONNX model must be at least 60 MiB and its JSON configuration at least 1 KiB; undersized cached entries are discarded and fetched again.
- A first-run network connection is still required. "Offline" means local inference after successful asset caching, not a zero-download installation.
- The ONNX inference session is retained in memory for the lifetime of the tab and reused across sequential voiceover requests; this avoids reloading the ~63 MiB model for every line.
- The shared Piper phonemizer has mutable output state, so synthesis and cache invalidation are serialized through one runtime queue. Cache clearing releases the retained ONNX session and runtime object URLs only after earlier synthesis work has completed.
- IndexedDB open failures are retryable. A blocked open reports a useful message, and a late success after that rejection closes its database connection instead of leaking it.

## WAV timeline metadata

`pcmWavDurationFrames` and `pcmWavWaveformPeaks` share a RIFF-aware PCM parser instead of assuming that audio data always starts at byte 44. The parser validates format, channel count, sample rate, bit depth, block alignment, chunk boundaries and duplicate metadata/data chunks. Waveform generation includes every channel and handles ancillary chunks (including odd-sized chunks with RIFF padding). Invalid metadata is shown as silence rather than a synthetic placeholder waveform.

Unsupported or malformed WAV metadata does not crash the voiceover panel; the panel falls back to the currently known clip duration.

## Existing audio editor integration

Generated WAV files become project assets and scene clips. The surrounding audio editor provides non-destructive source trimming, clip gain/pan/mute/fades, timeline split/duplicate/remove, up to 16 mixer buses, track gain/pan automation, isolated bus Stem WAV export, scene WAV mixdown and audio inclusion in video export. Generated viseme keys are linked to their originating clip so timeline moves, trims, splits, duplication and deletion keep mouth animation synchronized. When a new voiceover is inserted, existing manual keys and keys belonging to other clips are preserved and take precedence on frame collisions; generated keys are sampled across the full speech interval if the 1,000-key project budget is nearly exhausted.

## Track effects rack

Each mixer bus can optionally store a backwards-compatible effects object: three-band EQ (low/high shelves and a parametric mid band), compressor, feedback delay and locally generated algorithmic reverb. The rack is applied per bus in offline export and shared by every clip routed to that bus. Defaults are neutral, so legacy projects retain their sound. All parameters are clamped before graph construction. This is an integrated track-FX stage, not a claim of parity with a dedicated DAW; live monitoring, plugin hosting, LUFS mastering and advanced spectral tools remain future work.

## Validation

Focused tests in `scripts/test-audio-voiceover.mjs` cover project-schema audio assets and clips, speech segmentation, Unicode normalization, sentence and paragraph pauses, mono/stereo duration parity, malformed channel layouts, odd-sized ancillary RIFF chunks, multichannel waveform peak detection, full-mix solo/mute routing and isolated-stem mute handling. `scripts/test-audio-automation.mjs` covers automation interpolation and scheduling.

The local helper tests are part of the repository's `test:audio-voiceover` and `test:audio-automation` scripts. GitHub Actions must still confirm the complete test suite and TypeScript/Vite build; successful compilation does not replace a real browser synthesis check on a device with the required model assets.

## External audio import

The Voiceover panel and MCP both expose dialogue-driven ducking. `studio_audio_create_dialogue_block` atomically stores a WAV, creates its timeline clip, infers duration from the WAV, and optionally writes estimated viseme keys linked to that clip while preserving pre-existing mouth keys. The panel selects the dialogue bus and duck depth, then generates a mixer gain curve without modifying audio clips. MCP also exposes `studio_audio_generate_ducking`: it unions audible dialogue-clip intervals and writes attack/release gain keys to a selected music bus. Ducking is deterministic and timeline-driven (it does not run an audio side-chain detector); existing gain automation is never overwritten unless `replaceExisting=true` is explicitly supplied. The generated lane uses absolute linear gains, preserving the target track's static gain outside dialogue.

The scene voiceover panel can import browser-decodable WAV, MP3, OGG and WebM audio. The import path validates the source size (32 MiB maximum), decodes it with the browser Web Audio codec stack, then normalizes it to stereo PCM16 WAV at the decoded sample rate. Mono sources are duplicated to both output channels. This keeps the project timeline/export path on one predictable PCM format and avoids shipping codec-specific decode logic in the renderer.

The embedded asset format currently caps each audio asset at 2 MiB. Imports whose normalized WAV would exceed that limit are rejected with a duration-aware message; users must trim the source before importing. The browser must support the source codec. The import is local: audio bytes are not sent to a remote conversion service.
