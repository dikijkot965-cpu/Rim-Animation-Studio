# Editor cloud sync, AI Director and Quality Control

This milestone wires the already-implemented cloud transport and continuity analyzer into the editor UI, and exposes project-aware orchestration through MCP.

## Editor integration

- Cloud Project Sync panel supports authenticated push, pull and connection checks.
- It accepts a Supabase URL, publishable/anon key, and a short-lived user JWT.
- The JWT is held only in component memory and must have `role=authenticated`; service-role credentials are rejected.
- Project upload uses immutable SHA-256 objects and optimistic revision commits. A concurrent revision change returns a conflict instead of silently overwriting another editor.
- Pull validates the project schema and confirms the project ID before replacing the active project.

## AI Director and QC

- The deterministic AI Director planner reads the real Character DNA, skeleton, scene layers, camera, keyframes, duration and output settings.
- It emits an ordered task plan that maps to Character Studio, Scene Studio, Animation, Quality Control, Render and Delivery.
- The browser QC panel renders a bounded sample of up to 24 frames at native project resolution, downsamples the analysis copy to 320×180, and runs flicker, exposure and motion heuristics.
- Repair suggestions remain proposal-only. Character appearance and clothing pixel-region checks are not claimed unless a character tracker supplies regions or signatures.
- MCP exposes `studio_ai_director_plan` and `studio_quality_repair_plan` for model clients.

## Deployment boundary

The repository currently has no dedicated Supabase project for RIM Animation Studio. The connected Supabase projects discovered during this change belong to RIM Messenger, so their databases were deliberately not modified. The cloud panel is ready for a dedicated Studio Supabase project after its migrations and private buckets are provisioned.

The Node.js MCP server and FFmpeg worker require a container-capable public host with persistent storage. A Cloudflare Worker cannot directly run the existing Node filesystem/child-process MCP and FFmpeg services without a container runtime or a dedicated Worker-native port. No production MCP endpoint is claimed until that service is deployed and its authenticated endpoint is tested.
