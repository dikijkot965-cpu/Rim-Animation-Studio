# Changelog

## 2026-12-20 — Voiceover, audio MCP and cloud MP4 audio

- Added four on-demand Russian Piper medium voice profiles: Ruslan, Irina, Dmitri and Denis. Only the selected ONNX session remains active in memory; model/config assets are cached in IndexedDB.
- Preserved the selected voice ID and source text in project audio-asset metadata.
- Fixed project-schema handling so bounded partial mixer FX settings survive validation and persistence instead of being stripped.
- Added ten remote MCP audio tools for runtime status, timeline readback, mixer-track CRUD, clip CRUD, atomic batch clip updates and WAV voiceover attachment.
- Added least-privilege OAuth scope mapping: timeline/status reads use studio:read; audio writes use studio:write.
- Added deterministic Node-side stereo PCM16 mixdown for distributed project MP4 rendering. It includes clip/track gain, pan, mute/solo, automation and fades, then FFmpeg muxes AAC.
- Added a five-minute / 64 MiB cloud audio-render limit, audio preflight reporting, regression tests and updated architecture/audio/MCP documentation.

### Explicit limitations

- Piper inference remains browser-local. Remote MCP can import a generated WAV and manage its timeline, but cannot start an ONNX session inside a browser tab.
- The cloud Node mixdown does not yet reproduce the browser EQ/compressor/delay/reverb rack exactly.
- The separate public analysis edge and the Render Worker deployment are independent from the deployed studio-mcp Edge Function.
