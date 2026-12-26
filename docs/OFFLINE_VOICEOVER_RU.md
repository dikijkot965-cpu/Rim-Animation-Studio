# Offline voiceover in RIM Studio

## Architecture

RIM Studio uses Piper VITS with ONNX Runtime Web. Text phonemization is performed by the piper-phonemize/espeak-ng WebAssembly build; neural synthesis runs locally in the browser on the CPU. No paid synthesis API, remote inference service, or dedicated server is used.

On first use, the runtime scripts, WebAssembly binaries, language data, selected Russian model and model configuration are downloaded from the Piper voice repository and stored in a separate IndexedDB database. Later synthesis reads those cached files. The text of voiceover lines is not sent to a synthesis server.

## First launch and offline use

- Internet access is required once per selected voice to download its runtime/model assets (approximately 63 MB per ONNX model, plus runtime and language data).
- After all assets are cached successfully, synthesis can run without an internet connection.
- Clearing browser site data or IndexedDB removes the local cache and requires downloading the assets again.
- The model is not embedded in .rimanim projects.
- Generated WAV files are embedded in the current project as audio assets.
- The current project format limits an individual embedded asset to 2 MiB and the total embedded asset budget to 9 MiB. The generator rejects a WAV file that exceeds the per-asset limit.

## Voice and licensing

The available medium profiles are ru_RU-ruslan-medium, ru_RU-irina-medium, ru_RU-dmitri-medium and ru_RU-denis-medium from rhasspy/piper-voices. The repository displays an MIT license, but individual model cards identify training datasets whose licensing may differ or be unclear. Check each selected model card and dataset terms before commercial redistribution. Models are not copied into the Studio source tree or bundled into the application distribution.

## Current scope

- Four selectable Russian voices: Ruslan, Irina, Dmitri and Denis (medium).
- Speech tempo control through lengthScale.
- WAV preview and download.
- Embedding generated WAV files into the current .rimanim project.
- Placing generated lines as duration-bearing audio clips on the scene timeline at the current playhead.
- Dragging audio clips along the timeline; clip positions, gain and mute metadata are stored in the scene.
- Synchronized scene playback through the browser Web Audio API; playback starts at the current playhead and schedules unmuted clips at their frame positions.
- Model/runtime caching in IndexedDB, with only the currently selected ONNX session held in memory.
- Voice profile ID is preserved in the embedded asset description and tags.

The wider Audio Studio provides non-destructive source trimming and fades, up to 16 mixer buses, gain/pan automation, per-track EQ/compressor/delay/algorithmic reverb, isolated stem export, offline stereo WAV mixdown, WebM audio scheduling and a validated WAV-to-MP4 mux path. Cloud MP4 performs a Node-side stereo PCM mix for clips, routing, gain/pan automation, mute/solo and fades; the server mix is capped at five minutes/64 MiB. The cloud renderer does not yet reproduce the browser EQ/compressor/delay/reverb rack exactly. Piper phoneme IDs now produce an **estimated** viseme timeline (rest, closed, open, wide, round, teeth, tongue and labiodental shapes). Character DNA can also store a preferred Russian Piper voice, which the voiceover panel selects automatically for the active character. When a voiceover preview is added, those keys are applied to the currently selected scene character from the playhead. This is duration-distributed timing, not forced phoneme alignment. The rig inspector provides per-frame mouth-shape key creation, deletion and one-frame nudging for manual correction. Local and remote MCP can attach WAV assets, edit audio clips and read/write viseme tracks, but neither can start the browser-local Piper inference session. See `docs/AUDIO_STUDIO.md` for the integrated mixer architecture and limitations.

## Verification

Run `npm run test:audio-voiceover`, `npm run test:audio-automation`, `npm run test:audio-effects` and `npm run test:audio-node` for the project WAV contract, speech segmentation, RIFF metadata, routing, automation and effects-graph checks. All three are included in `npm run test:all`. The browser ONNX inference path and real-time audio output still require smoke tests on target devices; Node unit tests do not prove device-level inference or listening quality.
