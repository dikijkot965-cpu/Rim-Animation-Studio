-- Durable, owner-scoped production task state for the remote Studio MCP.
create table if not exists public.rim_studio_mcp_tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_name text not null check (project_name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}[.]rimanim$' and position('..' in project_name) = 0),
  status text not null default 'queued' check (status in ('queued','running','paused','completed','cancelled')),
  revision integer not null default 1 check (revision >= 1),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  stages jsonb not null check (jsonb_typeof(stages) = 'array' and jsonb_array_length(stages) between 1 and 9),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, id)
);

create index if not exists rim_studio_mcp_tasks_owner_created_idx
  on public.rim_studio_mcp_tasks(owner_id, created_at desc);

alter table public.rim_studio_mcp_tasks enable row level security;
revoke all on table public.rim_studio_mcp_tasks from public, anon, authenticated;
grant select, insert, update, delete on table public.rim_studio_mcp_tasks to service_role;

comment on table public.rim_studio_mcp_tasks is
  'Owner-scoped durable AI production tasks used by the remote RIM Studio MCP; all access is mediated by the authenticated Edge Function.';
