# RIM Studio — Supabase deployment state

Дата проверки: 2026-12-08

## Target project

- Supabase display name currently returned by the API: «Русский Императорский Мессенджер»
- Intended Studio label: «Студия»
- Project ref: `rmfjdzlybnuxywnqhcaj`
- Region: `eu-west-1`
- PostgreSQL: 17.11
- Organization plan: Free
- Status after restore: `ACTIVE_HEALTHY`
- API URL: `https://rmfjdzlybnuxywnqhcaj.supabase.co`

The project was selected explicitly by the owner. It was not replaced with the other project named «Императорский Мессенджер». The display-name update is still pending: the connected Supabase actions do not expose the Management API update-project operation. Supabase documents this as `PATCH /v1/projects/{ref}` with the `name` field; do not claim the rename until the API returns the new name.

## Existing resources preserved

The project contained a legacy `public.messages` table and a public `chat-photos` bucket. They were not dropped, renamed, or modified. The inspected table row count was zero. Keep these resources isolated from Studio code until an explicit cleanup/migration decision is made.

## Applied migrations

The database migration history was initially empty. The following migrations are now recorded:

1. `20261208135954_distributed_render_queue`
2. `20261208135956_cloud_project_sync`
3. `20261208140133_cloud_project_sync_invoker_hardening`
4. `20261208140156_cloud_project_sync_regex_fix`
5. `20261208140220_cloud_project_sync_rls_initplan_fix`

The queue table is protected by RLS and has no anon/authenticated table grants. Queue RPCs are executable by `service_role` only. Project revision metadata is owner-scoped by RLS; the revision writer is now `SECURITY INVOKER`, with authenticated execution and no anon/public execution. Revision rows cannot be updated or deleted by authenticated clients. Private buckets created: `rim-projects` (64 MiB bucket limit) and `rim-render-artifacts` (2 GiB bucket limit).

## Verification

- Project status: `ACTIVE_HEALTHY`.
- Migration history: all five versions listed by Supabase.
- Tables: `rim_render_jobs`, `rim_project_revisions`, `rim_project_heads` exist with RLS enabled.
- Queue transactional smoke test: claim → heartbeat → finish succeeded inside a rolled-back transaction; null lease duration was rejected.
- Revision RPC: verified `SECURITY INVOKER`, fixed `search_path`, anon execution denied, authenticated execution granted.
- Supabase advisors: Studio-owned RLS init-plan warnings and authenticated SECURITY DEFINER warning were eliminated. Remaining warnings are on the untouched legacy `public.messages` table (duplicate permissive policies).
- No Edge Functions or Auth users existed at inspection time. An authenticated user flow and an end-to-end cloud project upload/restore have not yet been verified.

## Not yet live

- Editor sign-in/user provisioning and a real authenticated upload/restore test.
- Worker service-role secret delivery to a trusted server-side runtime.
- Render frame upload, queue enqueue, worker claim, FFmpeg execution and MP4 result retrieval end to end.
- Global Storage upload limit and TUS settings have not yet been verified against the Free-plan ceiling.
- Public MCP currently remains the lightweight Cloudflare analysis endpoint; this database deployment does not by itself deploy the full Node.js MCP or FFmpeg workers.
