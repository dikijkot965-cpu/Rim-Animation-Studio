-- RIM Messenger is the identity provider for Studio MCP OAuth.
-- Its user UUIDs are external subjects and intentionally do not exist in this
-- separate Studio project's auth.users table. Keep owner UUIDs as opaque,
-- server-verified principals and enforce ownership in the service boundary.
begin;

alter table public.rim_mcp_oauth_codes
  drop constraint if exists rim_mcp_oauth_codes_owner_id_fkey;
alter table public.rim_mcp_oauth_tokens
  drop constraint if exists rim_mcp_oauth_tokens_owner_id_fkey;

-- MCP project persistence and durable tasks are also keyed by the verified
-- RIM Auth subject. Preserve the composite revision/head integrity constraint.
alter table public.rim_project_heads
  drop constraint if exists rim_project_heads_owner_id_fkey;
alter table public.rim_project_revisions
  drop constraint if exists rim_project_revisions_owner_id_fkey;
alter table public.rim_studio_mcp_tasks
  drop constraint if exists rim_studio_mcp_tasks_owner_id_fkey;

comment on column public.rim_mcp_oauth_codes.owner_id is
  'Verified external RIM Messenger Auth user UUID; not a local Studio auth.users reference.';
comment on column public.rim_mcp_oauth_tokens.owner_id is
  'Verified external RIM Messenger Auth user UUID; ownership is enforced by the MCP Edge Function.';
comment on column public.rim_project_heads.owner_id is
  'Verified external RIM Messenger Auth user UUID for projects accessed through Studio MCP.';
comment on column public.rim_project_revisions.owner_id is
  'Verified external RIM Messenger Auth user UUID for project revisions accessed through Studio MCP.';
comment on column public.rim_studio_mcp_tasks.owner_id is
  'Verified external RIM Messenger Auth user UUID; task ownership is enforced by the MCP Edge Function.';

commit;
