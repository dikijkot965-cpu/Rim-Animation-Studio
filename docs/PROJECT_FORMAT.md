# `.rimanim` project format — schema version 1

A `.rimanim` file is UTF-8 JSON with `format: "rimanim"` and `schemaVersion: 1`.

Top-level sections:
- `settings`: canvas dimensions and frame rate.
- `characters`: reusable Character DNA records, independent of scene placement.
- `scenes`: ordered production units containing layers, drawing objects, scene character instances, and keyframes.

Drawing objects may contain an optional `keyframes` array. Each transform keyframe stores a positive integer frame index, x/y position, rotation in degrees, x/y scale, and opacity. Older v1 projects without this optional field remain valid.

Import and save operations validate documents against a Zod schema. Unsupported schema versions are rejected rather than silently coerced. Future incompatible format changes must add an explicit migration from each supported prior version.


## Character mesh and skinning (schema v1, optional)

Character DNA may include an optional `mesh` object. A mesh contains:
- `vertices`: stable vertex IDs, bind-pose x/y coordinates and a map of bone influence weights.
- `polygons`: stable polygon IDs, ordered vertex ID references, fill/stroke styling and a layer ordering value.

A weighted mesh requires a skeleton. Every influence bone ID must exist in that skeleton; every polygon vertex ID must exist in the mesh. Vertex and polygon IDs must be unique within their respective collections. The deformation engine normalizes positive influence weights at evaluation time to tolerate small floating-point drift. Mesh QC reports non-normalized weights and malformed geometry; it does not silently rewrite the authored source mesh.

## Timeline and keyframe invariants

Object transform keys, scene-character transform keys and skeleton-pose keys use one-based integer frame indices. Each track rejects duplicate frame positions and duplicate key IDs. The project validator rejects keys beyond the owning scene duration. Moving a key must preserve its animated values, reject occupied frames and remain within scene bounds.

## Referential integrity

Character IDs are unique across the project. Scene IDs are unique across the project. Layer IDs and drawing-object IDs are unique within a scene. Scene-character instance IDs are unique within a scene. A scene-character must reference an existing Character DNA record. Pose keyframes require a skeleton and may reference only bone IDs in that skeleton.

The current v1 format embeds object data directly. A future format should move large raster/vector assets into a content-addressed asset package and retain stable asset IDs in the JSON manifest.


## Skeleton rigs and pose animation (schema v1, optional)

Character DNA may contain an optional `skeleton` object. Existing v1 projects without this field remain valid. A rig contains a `rootBoneId` and an ordered-independent list of bones. Each bone stores its stable ID, display name, parent ID, segment length, rest angle, current local rotation, signed rotation limits, and optional parent attachment fraction.

Angles are measured in degrees in canvas coordinates: +X points right, +Y points down, and positive angles rotate clockwise. Bone rotations are normalized to the signed range [-180, 180] before limits are applied. The rig must have unique IDs, exactly one root, valid parent references, positive finite lengths, valid attachment fractions, and no hierarchy cycles.

A scene character may contain optional `poseKeyframes`. Each pose keyframe maps bone IDs to local rotation offsets and may specify one of the supported easing modes. Missing bone values are interpreted as zero rotation. Pose keyframes are sparse and independent of the existing whole-character transform keyframes.

The deterministic animation module exposes forward-kinematics evaluation, shortest-path angular interpolation, two-bone IK with explicit unreachable-target reporting, and a standard 16-segment biped rig factory. IK currently supports a direct parent-child chain where the child attaches at the parent's endpoint. The editor renders and hit-tests rig bones, exposes a per-bone rotation control for the selected scene character, and stores/edits pose keyframes. Full rig authoring, IK target dragging, and mesh/skin deformation are not yet implemented.
