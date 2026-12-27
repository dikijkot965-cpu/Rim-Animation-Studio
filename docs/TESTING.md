# Testing guide

## Audio regression suites

Dialogue ducking tests cover overlap unioning, audible mute/solo routing, explicit replacement, final-frame clipping and rejection of unsafe frame arithmetic. The shared runtime in the remote Supabase MCP bundle must remain byte-identical to `src/audio/audioDucking.mjs`.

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

## GitHub Actions execution bounds

The main build workflow cancels superseded runs on the same ref, because only the newest main commit is a valid release candidate. The regression-suite step has a 35-minute hard timeout and the complete build/package job has a 90-minute timeout. A test suite that exceeds its budget fails visibly instead of holding the branch concurrency slot indefinitely. The CI concurrency group is versioned (`rim-animation-studio-ci-v2`) so a previously wedged run using the legacy group cannot block validation after the recovery change.

When CI is pending, inspect the oldest in-progress `Build, test and package RIM Animation Studio` run and its `Run core, worker, MCP and browser pixel-diff tests` step before attributing the delay to application code. Do not mark the suite as passed when the run is merely queued or cancelled.
