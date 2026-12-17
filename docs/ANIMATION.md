# Animation evaluation contract

## Deterministic frame model

RIM Studio uses one-based integer scene frames. The editor and offline renderer must evaluate the same keyframe data at the same requested frame. Frame evaluation is independent of playback timer cadence: playback chooses a frame, while the evaluator computes that frame's state deterministically.

## Keyframe invariants

- Keyframe frame numbers are positive integers.
- A track may contain at most 1,000 keyframes.
- Frame numbers must be unique within a track. Duplicate frames are rejected instead of being silently reordered or resolved differently by separate renderers.
- Character and object transform values must be finite and within the renderer's documented numeric bounds.
- Character pose tracks follow the same 1,000-key and unique positive-frame limits; each pose is a bounded map of finite bone rotations with a supported easing mode.
- Object opacity is in the inclusive range 0–1; object scale must be positive and no greater than 100.
- Camera zoom is in the range 0.1–8; camera rotation is bounded to ±360 degrees. Every camera key is validated before selecting the requested frame, including keys outside the active interpolation segment.
- Character transform scales are bounded to ±100; pose identifiers and pose entry counts are bounded before interpolation.
- Project import applies the same track ceilings and numeric limits before scenes enter the editor or render pipeline.
- Invalid tracks fail explicitly. They must not leak NaN or Infinity into Canvas transforms or exported pixels.

## Interpolation

- Position, scale and opacity use linear interpolation after the track's selected easing curve; character transforms without an easing field remain linear.
- Supported easing curves: linear, ease-in, ease-out and ease-in-out.
- Rotation follows the shortest angular path.
- Values before the first key and after the last key hold the endpoint value.
- A non-finite requested frame is normalized to the first valid key by camera, object and character transform evaluators; scene evaluation rejects non-finite requested frames.

## Scene evaluation

The scene evaluator clamps valid requested frames to the scene duration. Scene duration must be an integer from 1 through 10,800 frames; malformed durations are rejected consistently by browser and Node renderers rather than silently repaired. Scene dimensions must remain positive finite values.

Compositor ordering is ascending z-index, then ascending source order. When z-index comparison is non-finite, source order provides the deterministic fallback, matching the Node compositor.

## Regression coverage

Run:

`npm run test:camera`

This suite covers camera forward/inverse transforms, camera keyframe interpolation, character transform and pose parity between browser and Node, malformed/oversized tracks, timeline navigation and virtualization, deterministic scene ordering, large-scene evaluation and one-based duration bounds.

Run `npm run test:all` for the full regression suite, including browser Canvas versus Node PNG parity. A passing math suite does not replace the Pixel-Diff browser/export test.
