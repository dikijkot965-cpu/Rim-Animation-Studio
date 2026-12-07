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

A public Cloudflare Worker MCP endpoint is deployed at `https://rim-animation-mcp.dikijkot965.workers.dev/mcp`. GitHub Actions verifies its `/healthz` response and `tools/list` on every main-branch build.

The full Node.js MCP server and FFmpeg worker require a container-capable public host with persistent storage. The connected Cloudflare account's Containers API explicitly returns `401 Unauthorized` with the requirement to use the Workers Paid plan; no paid upgrade was made. Therefore the distributed FFmpeg worker replicas and the full Node.js MCP service are not deployed.

The Supabase account currently has no dedicated RIM Animation Studio project. Existing projects belong to RIM Messenger, so the Studio migrations were not applied to them. Cloud sync is integrated in the editor, but live cloud storage remains inactive until a dedicated Studio project is provisioned and its migrations are applied.


## On-demand worker replicas without Cloudflare Containers

A GitHub Actions workflow `.github/workflows/distributed-render-worker-pool.yml` provides an ephemeral alternative to an always-on container service:

1. Add repository Actions secrets `RIM_STUDIO_SUPABASE_URL` and `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY` after creating the dedicated Studio Supabase project and applying the migrations.
2. Open Actions → **RIM distributed render worker pool** → Run workflow.
3. Choose 1–5 parallel replicas and a 5–30 minute claim window.

Each replica runs the existing Node.js/FFmpeg worker on a GitHub-hosted runner, claims jobs atomically from the Postgres queue, and uses leases for recovery. The configured runtime stops workers from claiming new jobs; an in-flight render may finish after that window. This is an on-demand burst pool, not a permanently running service, and remains inactive until the two repository secrets are configured.
