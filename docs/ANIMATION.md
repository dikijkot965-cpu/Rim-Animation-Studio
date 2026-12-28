# Animation evaluation contract

## Deterministic frame model

RIM Studio uses one-based integer scene frames. The editor and offline renderer must evaluate the same keyframe data at the same requested frame. Frame evaluation is independent of playback timer cadence: playback chooses a frame, while the evaluator computes that frame's state deterministically.

## Keyframe invariants

- Keyframe frame numbers are positive integers.
- A track may contain at most 1,000 keyframes.
- Frame numbers must be unique within a track. Duplicate frames are rejected instead of being silently reordered or resolved differently by separate renderers.
- Character and object transform values must be finite and within the renderer's documented numeric bounds.
- Character pose tracks follow the same 1,000-key and unique positive-frame limits; each pose is a bounded map of finite bone rotations with a supported easing mode.
- Object opacity is in the inclusive range 0–1; object scale is signed to support mirroring, with absolute magnitude in the inclusive range 0.01–100.
- Camera zoom is in the range 0.1–8; camera rotation is bounded to ±360 degrees. Every camera key is validated before selecting the requested frame, including keys outside the active interpolation segment.
- Character transform scales are bounded to ±100; pose identifiers and pose entry counts are bounded before interpolation.
- Browser and Node object-transform evaluators accept the same signed scale range; singular near-zero scales are rejected consistently.
- Project import applies the same track ceilings and numeric limits before scenes enter the editor or render pipeline.
- Invalid tracks fail explicitly. They must not leak NaN or Infinity into Canvas transforms or exported pixels.

## Interpolation

- Position, scale and opacity use linear interpolation after the track's selected easing curve; character transforms without an easing field remain linear.
- Supported easing curves: linear, ease-in, ease-out and ease-in-out.
- Rotation follows the shortest angular path.
- Values before the first key and after the last key hold the endpoint value.
- A non-finite requested frame is normalized to the first valid key by camera, object and character transform evaluators; scene evaluation rejects non-finite requested frames.

## Skeleton evaluation complexity

Rig validation and forward-kinematics evaluation are bounded by the 256-bone schema ceiling. Parent-first ordering uses an ID map and visited set; attachment lookup reuses the same ID map. The traversal is linear in bone count after validation, including rigs whose serialized bone array is reverse-topological. Evaluation preserves the original serialized output order and never mutates imported rig data.

Regression coverage includes a maximum-size 256-bone reversed chain and verifies the final world endpoint, output cardinality and input immutability.

## Character IK coordinate conversion

IK targets are supplied in world/canvas coordinates and converted through the inverse character transform before solving in rig-local space. The conversion preserves the sign of each scale axis, so mirrored characters and non-uniform scaling do not invert or collapse the target incorrectly. Singular or non-finite transforms fail closed. Foot Plant uses the same inverse transform for its world-horizontal foot direction.

## Scene evaluation

The scene evaluator clamps valid requested frames to the scene duration. Scene duration must be an integer from 1 through 10,800 frames; malformed durations are rejected consistently by browser and Node renderers rather than silently repaired. Scene dimensions must remain positive finite values.

Compositor ordering is ascending z-index, then ascending source order. When z-index comparison is non-finite, source order provides the deterministic fallback, matching the Node compositor.


## Lip-sync and viseme evaluation

Character instances may contain one-based `mouthKeyframes` with `rest`, `closed`, `open`, `wide`, `round`, `teeth`, `fv` and `tongue` visemes. The active shape is the latest keyframe at or before the requested frame; before the first keyframe, the renderer uses `rest`. The browser Canvas preview and Node frame renderer apply the same active viseme after evaluating the character head transform. Mesh-backed and procedural characters share this local mouth-geometry contract.

## Facial performance tracks

Scene character instances may contain an optional `faceKeyframes` track (maximum 1,000 keys). Each key stores normalized controls for left/right eyelid openness (0–1), gaze X/Y (-1–1), left/right brow pose (-1–1), jaw opening (0–1), and smile (-1–1). Frames and IDs must be unique within the track. The track is optional, so legacy projects retain the original face rendering.

The shared deterministic evaluator holds endpoint values outside the authored range and linearly interpolates controls between adjacent one-based frames. Invalid IDs, duplicate frames, non-finite values, and over-limit tracks are rejected. The evaluated state is consumed by the browser Canvas renderer and the offline Node rasterizer; the deployed Supabase shared renderer mirrors the same implementation. Jaw opening can drive a neutral mouth into an open pose, while explicit viseme keys retain precedence once jaw opening is below its activation threshold.

The character inspector exposes the eight controls as a keyframe authoring panel; saving replaces the current-frame key without duplicating frames. The panel can also delete the key at the playhead; the delete action is disabled when the current frame has no authored key. The local and Supabase MCP endpoints also expose `studio_set_character_face_keyframes`, which replaces one instance's facial track under project SHA-256 optimistic concurrency. Each key is schema-validated, frames and IDs are unique, frames must fit the scene duration, and the total track is capped at 1,000 keys. Project validation applies the same scene-duration bound to viseme and facial tracks. `studio_capabilities.featureFlags.faceKeyframeAuthoring` reports whether the endpoint exposes this operation. `studio_read_character_timeline` returns the sorted facial and viseme tracks with their key counts, so MCP clients can round-trip edits without reading the full project. Current scope is a procedural facial-control layer over the existing head attachment: eye blink/open amount, gaze offset, brow pose, jaw opening and smile. It is not a full anatomical facial rig, blendshape editor, or phoneme-level speech alignment system. Those require authored character-specific facial geometry and dedicated editing tools.

## MCP capability discovery

Both local and remote MCP expose `studio_capabilities`. In addition to the live tool list and registry fingerprint, the response now contains a `featureFlags` map derived from the actual registered tool names. A false flag means the corresponding tool contract is not exposed by that endpoint; it must not be inferred from editor-only code or from a feature domain label. The current remote registry exposes animation-layer authoring (`studio_upsert_animation_layer`), Bézier easing (`studio_set_bezier_curve`), deterministic secondary motion (`studio_set_secondary_motion`), two-bone IK (`studio_solve_character_ik`) and foot planting (`studio_solve_foot_plant`). Semantic frame diff is available through `studio_diff_scene_frames`.

## Cloud starter character project

`studio_create_starter_project` creates a new owner-scoped cloud `.rimanim` project from the same self-contained 16-bone humanoid starter used by the local editor. It includes a named rig with joint limits and attachment points, a visible procedural character instance, transform and pose keys at frames 1/24/48, and deterministic breathing. The template uses no external assets, so it is immediately readable and renderable. The operation creates an immutable project revision and refuses to overwrite an existing project name; read the project afterward to obtain its current SHA-256 before making further changes. `projectTitle` is optional; `name` is the safe `.rimanim` filename.

## MCP: rig, pose and character timeline readback

- `studio_read_character_rig` returns the complete bone catalog, parent/child links, rest angles, default rotations, joint limits and attachment fractions. Coordinates use +X right, +Y down; positive angles are clockwise. The current schema does not store a separate bind-pose object: `restAngle` is the rest orientation and `rotation` is the default local offset.
- `studio_read_character_rig` consumes the exact instance transform returned by frame evaluation, including cubic Bézier easing, so world-space bone endpoints stay aligned with the rendered character instead of silently using a linear approximation.
- `studio_read_character_timeline` returns all transform and pose keyframes for one scene instance in ascending frame order.
- `studio_evaluate_character_pose` evaluates the pose track at an exact one-based frame, including easing and defaults for bones omitted from sparse keyframes. It returns both bone IDs and names. The result also includes the evaluated instance transform and `worldPoseByBoneId`: world-space start/end coordinates, world angle, source bone length and scaled world length for every bone. Bone attachment fractions are applied when deriving child joint origins; instance translation, rotation and signed axis scale are applied after rig-local hierarchy evaluation.
- `studio_set_character_pose_by_name` writes a pose keyframe using exact bone names. Names are matched case-insensitively after trimming. Duplicate names are rejected as ambiguous; use the existing ID-based pose tool for those rigs. Joint limits and project revision guards remain enforced.
- Readback tools require `studio:read`; pose authoring requires `studio:write`.


## Batch character timeline editing

`studio_batch_edit_character_timeline` edits the transform track, pose track or both for one scene instance. The source range is inclusive. Supported operations are:

- `shift`: move selected keys by integer `offsetFrames`.
- `scale`: scale selected frame offsets relative to `fromFrame` using `scaleFactor`.
- `copy`: duplicate the selected range to `targetFrame`; copied keys receive new IDs.
- `delete`: remove selected keys.

Every operation checks scene bounds, duplicate target frames and the 1,000-key limit. Existing destination keys cause an error unless `replaceExisting=true`; copy cannot overlap its source range. Writes require the current project SHA-256 and create a recoverable project snapshot.

## Regression coverage

Run:

`npm run test:camera`

This suite covers camera forward/inverse transforms, camera keyframe interpolation, character transform and pose parity between browser and Node, malformed/oversized tracks, timeline navigation and virtualization, deterministic scene ordering, large-scene evaluation and one-based duration bounds.

Run `npm run test:all` for the full regression suite, including browser Canvas versus Node PNG parity. A passing math suite does not replace the Pixel-Diff browser/export test.


## Named-pose clip authoring

`studio_animate_pose_clip` creates an inclusive pose transition from two poses stored in one Character DNA pose library. The caller supplies the scene, instance, Character DNA ID, source/destination pose names, `startFrame`, and `durationFrames`. The end frame is `startFrame + durationFrames`.

The helper samples the transition on the shortest angular path, clamps every sample to the corresponding joint limits, and writes deterministic pose keys. `sampleCount` controls the number of intervals (1–999, never greater than the duration); it defaults to at most 24 intervals. `easing` supports linear, ease-in, ease-out and ease-in-out. Existing pose keys inside the inclusive range are rejected by default; set `replaceExisting=true` to replace keys in that range. Keys outside the range are retained. The source project is not mutated, the 1,000-keyframe limit is enforced, and MCP writes require the current project SHA-256.

## High-level character transform blocks

`studio_animate_transform` creates a deterministic two-key transform segment for a character instance. The caller supplies explicit `from` and `to` transforms (`x`, `y`, `rotation`, `scaleX`, `scaleY`), a one-based `startFrame`, and `durationFrames`. The end key is written at `startFrame + durationFrames`; the interval is inclusive. Supported easing modes are `linear`, `ease-in`, `ease-out` and `ease-in-out`, applied from the start key toward the end key.

The operation validates scene bounds, finite transform values, character identity and the 1,000-key track ceiling. Existing keys inside the inclusive interval are rejected by default. `replaceExisting=true` explicitly replaces only keys in that interval; all outside keys are preserved. Writes require the current project SHA-256 and are revision-snapshotted by the MCP mutation layer. This helper is intentionally explicit rather than inferring a start pose from a potentially sparse or discontinuous track.

Example payload:

```json
{
  "name": "episode.rimanim",
  "sceneId": "scene-1",
  "instanceId": "character-instance-1",
  "expectedSha256": "<current-64-character-project-sha256>",
  "startFrame": 48,
  "durationFrames": 24,
  "from": {
    "x": 240,
    "y": 720,
    "rotation": 0,
    "scaleX": 1,
    "scaleY": 1
  },
  "to": {
    "x": 720,
    "y": 720,
    "rotation": 0,
    "scaleX": 1,
    "scaleY": 1
  },
  "easing": "ease-in-out"
}
```


Character transform keyframes support the same four easing modes as object and camera tracks. Easing belongs to the left/start key and shapes the segment leading to the next key. The browser evaluator, headless Node renderer and project schema validate the same easing vocabulary; unknown values are rejected rather than silently treated as linear.


## High-level camera follow

`studio_camera_follow` generates a camera track for one character instance over an inclusive frame range. It samples the range start and end plus every character transform key inside the range, placing camera centers at the evaluated character positions. Optional zoom, rotation and easing settings are applied consistently to the generated keys.

Existing camera keys inside the requested range are protected by default. `replaceExisting=true` replaces only keys in that range and preserves all outside camera animation. The helper validates the target instance, scene bounds, camera numeric limits and the 1,000-key ceiling; the MCP mutation uses the current project SHA-256 and stores a recoverable revision.


## Drawing-layer timeline API

`studio_read_layer_timeline` returns every vector drawing object's transform keyframes in chronological order and a compact frame index for raster cels on one layer. It does not transfer raster pixel data. The response includes object/cel counts, layer lock state and scene duration so an agent can plan bounded edits without reading the full project.

`studio_batch_edit_layer_timeline` applies the same inclusive-range `shift`, `scale`, `copy` and `delete` operations used by character timeline editing to one drawing object's transform track. It enforces scene bounds, duplicate-frame and collision checks, the 1,000-keyframe limit, locked-layer protection and expected project SHA-256. Copy assigns new keyframe IDs; `replaceExisting=true` is required to overwrite destination keys. Every mutation creates a recoverable project revision.


Animation layers are stored per character instance and evaluated in order. `override` blends a sampled transform/pose toward the layer value by weight; `additive` treats transform position, rotation and bone rotations as offsets, with scale applied multiplicatively. Cubic Bézier easing uses `cubic-bezier(x1,y1,x2,y2)` with x controls in [0,1] and y controls in [-10,10]. Secondary motion is deterministic from absolute frame/FPS and supports breathing, idle and overlap. The existing two-bone IK solver is reused by `solveFootPlant`, which validates the upper/lower/foot chain and reports endpoint error.


`studio_solve_foot_plant` is available alongside two-bone IK authoring. The editor's rig panel exposes target coordinates, chain selection, bend direction and a separate Foot Plant action. Foot planting constrains the foot bone to a horizontal world-space endpoint and reports the residual error; joint limits remain authoritative.


### Editor controls

The character inspector exposes layer creation, rename, reorder, enable/disable, Override/Additive mode, weight, transform and per-bone pose keyframes, value editing, and deletion at the current frame. The Timeline can move layer keys with collision protection. Cubic Bézier keys expose editable x1/y1/x2/y2 controls in the inspector. Secondary-motion controls expose type, amplitude, frequency, phase and optional bone IDs. IK target inputs are scene-space; the editor inverse-transforms them into character-local rig coordinates, including rotation and non-uniform scale. Foot Plant compensates the local foot angle so the planted foot remains horizontal in scene space.

## Deterministic path animation

The MCP tool `studio_animate_path` generates a bounded character transform track from 2–128 absolute scene-space control points. It samples a Catmull–Rom path into unique one-based frame keys, optionally aligns character rotation to the path tangent, supports fixed rotation/scale and easing, and rejects frame collisions unless replacement is explicit. Sampling is capped at 1,000 total track keys and cannot exceed the scene duration. The same mutation is available to local and remote MCP; `npm run test:path-animation` covers endpoints, tangent orientation, collision guards and immutability.

## Cinematic camera shots

`studio_camera_shot` creates a bounded camera shot for one to eight animated character instances. The `wide`, `medium`, `close`, and `insert` presets set a maximum framing zoom; the solver samples each subject's transform at both shot boundaries, computes a padded group bounding box, and fits the full group inside the scene dimensions. `subjectRadius` is the framing radius around each character origin (default 80 scene units). It writes two camera keys, preserves all keys outside the range, and rejects collisions unless `replaceExisting=true`. Local and remote MCP use the same deterministic implementation.

## Cinematic camera moves

`studio_camera_move` authors a bounded two-key camera move: `pan` shifts the camera horizontally in scene units, `tilt` shifts it vertically, `dolly` multiplies zoom, and `roll` rotates the view. `orbit` moves the camera centre around an explicit `focusX/focusY` point and rotates the view by the same angle. The starting state is evaluated from the camera track at `startFrame`; the end state is derived from the requested move. Existing keys outside the interval are preserved, in-range collisions require `replaceExisting=true`, and the 1,000-key limit is enforced. Local and remote MCP share the same implementation; the operation is covered by motion-library and remote-dispatch tests.


## Handheld camera shake

`studio_camera_shake` writes a deterministic, sampled camera track over a bounded frame range. Amplitude is measured in scene units, frequency in cycles per second, rotation amplitude in degrees, and decay controls the exponential envelope. Frequency is capped at half the scene FPS to avoid temporal aliasing. The shake is faded to zero at both range boundaries so it joins the underlying camera track without a positional or rotational pop. The base camera is evaluated at every sample before the shake offset is added. Existing keys outside the range are preserved; in-range collisions require `replaceExisting=true`. Sample count is bounded by the range length and the 1,000-key camera-track limit. Local and remote MCP use the same implementation.

## Character-specific named pose library

Character DNA may store an optional `poseLibrary` (maximum 100 named poses). Legacy projects without the field remain valid. Each entry has a stable ID, case-insensitively unique name, description and bounded bone-ID-to-local-rotation map. Project validation checks rig membership and joint limits. MCP exposes `studio_read_character_pose_library` and `studio_manage_character_pose_library`; the latter supports `save`, `delete`, `apply` and `blend`. Save/delete increment Character DNA revision and reject locked characters. Apply/blend require an instance of the same Character DNA, an in-range scene frame and explicit collision replacement. Blending follows the shortest angular path and clamps to each bone's limits. All writes use the existing optimistic SHA-256 guard and recoverable revision path.


## Procedural walk, run and idle cycles

`studio_generate_character_cycle` creates a deterministic, bounded transform track for a selected character instance and can also create a bone-pose track using explicit semantic bone-ID mappings (`leftHip`, `rightHip`, `leftKnee`, `rightKnee`, `leftShoulder`, `rightShoulder`). `speed` is cycles per second, `stride` is scene units per cycle, and body bob, arm swing and knee bend are independently parameterized. Sampling is frame-based and capped at 1,000 keys per track. Existing keys outside the requested range are preserved; collisions require explicit replacement. Bone rotations are clamped to each joint's limits.


## Rig constraints

Character instances may store up to 128 deterministic rig constraints. The evaluator applies them after base pose tracks, animation layers and secondary motion, in their stored order. Constraints support inclusive frame ranges, enable/disable, blending weight, and joint-limit clamping.

- `aim` / `look-at`: orient one bone toward a target point. Targets default to scene coordinates and are transformed through the character instance transform; `targetSpace: "character"` accepts character-local coordinates.
- `pin`: solve a direct two-bone chain to a target point using a selected bend direction. The child must attach at the parent endpoint. Unreachable targets produce the closest joint-limit-clamped pose rather than invalid values.
- `parent`: parent-bone orientation constraint. The driven bone follows the target bone's world angle plus `offsetDegrees`; this first version does not transfer positional offsets or reparent the skeleton hierarchy.

The MCP tool `studio_set_rig_constraints` replaces the constraint stack atomically using the current project SHA-256. Constraint IDs must be unique, targets finite, weights within [0,1], and all bone references must belong to the instance's Character DNA. Project import validates constraint type-specific arguments, bone references, pin-chain topology and frame ranges against the target scene before a project can be accepted. The browser scene evaluator, local Node headless renderer, Supabase remote MCP renderer and MCP pose readback use the same constraint evaluator. Headless rendering applies constraints after animation layers and secondary motion, using the evaluated instance transform for scene-space targets. Frame-range boundaries are inclusive; inactive constraints leave the rendered pose unchanged. Regression coverage compares actual headless PNG output with and without active constraints. Constraint solving uses the same clamped head/torso/limb-adjusted bone lengths as the visible browser and headless character renderers; the authored Character DNA lengths remain unchanged. This keeps pin reachability, IK endpoints, pose readback and rendered proportions in the same coordinate geometry.


## Scene composition templates and character layout

The shared \`sceneComposition.mjs\` module supplies deterministic scene scaffolds for \`blank\`, \`dialog-two-shot\`, \`walk-through\` and \`room-preset\`. The dialog template requires exactly two existing Character DNA records; the walk-through template requires at least one and creates explicit start/end transform keys. The room preset creates editable wall, floor and window geometry on named layers. All templates use the existing \`.rimanim\` scene, layer, camera and object schemas; no parallel scene format is introduced.

\`layoutSceneCharacters\` supports bottom alignment, center-Y alignment, even horizontal spacing, facing each other and a fixed distance for a two-character pair. It applies constant offsets to every transform key in each selected track, preserving frame positions, easing and relative motion. Operations clone the project before editing, reject unknown/duplicate instances and return before/after transforms. They are revision-bound write operations in local and remote MCP and require \`studio:write\`.

The layout helper operates on character root transforms. It does not infer mesh bounds, foot contact or hand/prop attachment points; use camera framing and rendered-frame QC after layout.


## Bone-aware prop interaction

\`applyPropInteraction\` authors \`take\`, \`put\` and \`snap-hand\` operations against an evaluated hand-bone endpoint. The MCP adapters use the same frame pose evaluator and rig readback used by the animation system, then create bounded object transform keyframes. Take/put preserve the pre-existing object transform at the start/release endpoints; snap-hand creates one exact-frame contact key. Object keyframes outside the touched frames remain unchanged, and collisions require explicit \`replaceExisting=true\`.

Contact offsets and rotation offsets are explicit inputs. The object is positioned by its visual center relative to the hand endpoint. This helper authors the interaction keys; it does not create a full continuous hand-object constraint or guarantee mesh-level collision-free contact. The layer must be unlocked and the selected Character DNA must contain the requested hand bone.


## Sampled rig stability review

The scene review pack now includes a deterministic rig-stability pass over the same 2–16 rendered sample frames. It evaluates the authored pose tracks, animation layers, secondary motion and rig constraints, then reports:
- `foot_sliding`: residual error between an explicitly pinned foot/ankle/paw/toe endpoint and its world-space contact target;
- `bone_intersection`: interior crossings between non-hierarchical 2D skeleton segments;
- `out_of_frame`: skeleton endpoints outside the sampled camera frame after camera translation, zoom and rotation.

These are technical diagnostics, not automatic artistic judgments. Foot-contact analysis requires an explicit `pin` constraint and a recognizable foot-bone ID/name. Segment checks do not replace skinned-mesh collision tests; out-of-frame checks do not include raster or mesh silhouettes. The review remains sample-based, so defects between sample frames can be missed.


## Proportion-aware rig readback

Rig readback preserves each authored bone `length` and adds `effectiveLength` after applying the character's head, torso and limb proportions. The reported rest/default/current world-space endpoints are calculated using effective lengths, then transformed by the instance scale and rotation when an instance/frame is requested. The same clamped proportion factors are used by the stability analyzer's constraint solver, preventing false foot-contact residuals when a character has non-default proportions. The source length remains available for editing and round-trip compatibility.


## Semantic shot review sampling

The MCP shot review pack prioritizes the scene start/end, authored object/character transform keys, character pose keys, viseme keys, animation-layer keys, camera keys, active pin-constraint contact boundaries and numeric motion extrema detected from adjacent keyframe slopes. Remaining slots are filled with evenly spaced samples. Selection is deterministic, chronological in the returned report and bounded to the requested 2–16 frames. Each rendered sample includes a `reasons` list, and the report exposes `sampleFrameReasons` plus `sampleStrategy`, so a reviewer can see why a frame was included. This is a key-event review strategy, not exhaustive per-frame verification.
