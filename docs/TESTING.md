# Testing guide

## Audio regression suites

- npm run test:audio-voiceover — speech text handling, WAV metadata and Russian Piper profile/cache contract.
- npm run test:audio-import — imported WAV normalization and source bounds.
- npm run test:audio-automation — frame-space automation interpolation and pan offsets.
- npm run test:audio-effects — effect defaults, clamping, stable DSP graph and project-schema persistence.
- npm run test:audio-node — deterministic Node PCM16 mixdown, gain/pan, automation, fades, mute/solo, malformed WAV rejection and five-minute limit.

## MCP integration

- npm run test:studio-mcp — remote MCP core and OAuth/PKCE tests, including the end-to-end audio workflow: create mixer track, update FX, attach WAV, read timeline, batch-edit clips, detach/delete and verify voice metadata.
- npm run test:syntax — syntax checks for the MCP audio module and Node audio renderer.
- npm run test:all — complete repository regression sequence.

The core test harness stages the JavaScript audio runtime modules beside the compiled TypeScript output. Keep this staging list synchronized with runtime imports from audioExport.ts.

## Verification boundaries

A passing unit/integration suite is not a listening test. Cloud MP4 audio tests verify deterministic PCM structure and FFmpeg input wiring; they do not establish exact parity with browser OfflineAudioContext effects. The public MCP smoke test is separate from project-level unit tests.
