# `.rimanim` project format — schema version 1

A `.rimanim` file is UTF-8 JSON with `format: "rimanim"` and `schemaVersion: 1`.

Top-level sections:
- `settings`: canvas dimensions and frame rate.
- `characters`: reusable Character DNA records, independent of scene placement.
- `scenes`: ordered production units containing layers, drawing objects, scene character instances, and keyframes.

Drawing objects may contain an optional `keyframes` array. Each transform keyframe stores a positive integer frame index, x/y position, rotation in degrees, x/y scale, and opacity. Older v1 projects without this optional field remain valid.

Import and save operations validate documents against a Zod schema. Unsupported schema versions are rejected rather than silently coerced. Future incompatible format changes must add an explicit migration from each supported prior version.

The current v1 format embeds object data directly. A future format should move large raster/vector assets into a content-addressed asset package and retain stable asset IDs in the JSON manifest.
