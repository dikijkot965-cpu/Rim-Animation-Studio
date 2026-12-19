# Voiceover subsystem

## Current implementation

RIM Studio voiceover is a local browser-side Piper TTS workflow. The current shipped voice profile is Russian `ru_RU-ruslan-medium`; inference runs through ONNX Runtime Web (WASM), with phonemization through the Piper WASM runtime.

The first use requires a network connection to retrieve the model and runtime assets. Downloaded assets are cached in IndexedDB. Once the required assets are cached, speech synthesis itself runs locally and does not send the entered script to a hosted speech API.

## Synthesis pipeline

1. Validate the script (1–1,200 characters).
2. Load or initialize the cached Piper runtime.
3. Load or download the Russian model and its matching JSON configuration.
4. Normalize text to Unicode NFC and split it into sentence/paragraph segments.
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

## WAV timeline metadata

`pcmWavDurationFrames` scans RIFF chunks instead of assuming that audio data always starts at byte 44. It reads PCM format, channel count, sample rate, bit depth and data-chunk length. Duration is calculated using interleaved channel count, so equivalent mono and stereo recordings map to the same timeline duration.

Unsupported or malformed WAV metadata does not crash the voiceover panel; the panel falls back to the currently known clip duration.

## Existing audio editor integration

Generated WAV files become project assets and scene clips. The surrounding audio editor provides non-destructive source trimming, clip gain/pan/mute/fades, timeline split/duplicate/remove, up to 16 mixer buses, track gain/pan automation, isolated bus Stem WAV export, scene WAV mixdown and audio inclusion in video export.

## Validation

Focused tests in `scripts/test-audio-voiceover.mjs` cover project-schema audio assets and clips, speech segmentation, Unicode normalization, sentence and paragraph pauses, mono/stereo duration parity, malformed channel layouts and RIFF files containing ancillary chunks.

The pure speech-segmentation and WAV-metadata tests were also executed locally with Node's test runner during the current engineering session. The full repository test suite, TypeScript/Vite build and real browser Piper synthesis still require the corresponding GitHub Actions/browser verification; they must not be inferred from the focused helper tests.
