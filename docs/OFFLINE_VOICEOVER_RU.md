# Offline voiceover in RIM Studio

## Architecture

RIM Studio uses Piper VITS with ONNX Runtime Web. Text phonemization is performed by the piper-phonemize/espeak-ng WebAssembly build; neural synthesis runs locally in the browser on the CPU. No paid synthesis API, remote inference service, or dedicated server is used.

On first use, the runtime scripts, WebAssembly binaries, language data, Russian model and model configuration are downloaded from public project repositories and stored in a separate IndexedDB database. Later synthesis reads those cached files. The text of voiceover lines is not sent to a synthesis server.

## First launch and offline use

- Internet access is required once to download the runtime and Russian voice model (approximately 63 MB for the ONNX model, plus runtime and language data).
- After all assets are cached successfully, synthesis can run without an internet connection.
- Clearing browser site data or IndexedDB removes the local cache and requires downloading the assets again.
- The model is not embedded in .rimanim projects.
- Generated WAV files are embedded in the current project as audio assets.
- The current project format limits an individual embedded asset to 2 MiB and the total embedded asset budget to 9 MiB. The generator rejects a WAV file that exceeds the per-asset limit.

## Voice and licensing

The initial configuration uses the Russian ru_RU-ruslan-medium model from rhasspy/piper-voices. The model repository displays an MIT license, but its model card identifies the training dataset source without a clear dataset license. Check the exact voice and dataset terms before commercial redistribution. The model is not copied into the Studio source tree or bundled into the application distribution.

## Current scope

- One Russian voice: Ruslan (medium).
- Speech tempo control through lengthScale.
- WAV preview and download.
- Embedding generated WAV files into the current .rimanim project.
- Placing generated lines as duration-bearing audio clips on the scene timeline at the current playhead.
- Dragging audio clips along the timeline; clip positions, gain and mute metadata are stored in the scene.
- Synchronized scene playback through the browser Web Audio API; playback starts at the current playhead and schedules unmuted clips at their frame positions.
- Model/runtime caching in IndexedDB.

The wider Audio Studio now provides non-destructive source trimming and fades, up to 16 mixer buses, gain/pan automation, per-track EQ/compressor/delay/algorithmic reverb, isolated stem export, offline stereo WAV mixdown, WebM audio scheduling and a validated WAV-to-MP4 mux path. The offline MP4 mix path shares the five-minute browser mixdown limit. Still not implemented: live monitoring of the track FX rack, multiple voice selection, per-character voice profiles, dialogue transcription, phoneme alignment and lip-sync authoring. See `docs/AUDIO_STUDIO.md` for the integrated mixer architecture and limitations.

## Verification

Run `npm run test:audio-voiceover`, `npm run test:audio-automation` and `npm run test:audio-effects` for the project WAV contract, speech segmentation, RIFF metadata, routing, automation and effects-graph checks. All three are included in `npm run test:all`. The browser ONNX inference path and real-time audio output still require smoke tests on target devices; Node unit tests do not prove device-level inference or listening quality.
