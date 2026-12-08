-- Durable, user-bound MCP credentials. Raw bearer tokens are never stored.
create table if not exists public.rim_mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  label text not null check (char_length(btrim(label)) between 1 and 80),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index if not exists rim_mcp_tokens_owner_created_idx
  on public.rim_mcp_tokens(owner_id, created_at desc);

create index if not exists rim_mcp_tokens_active_owner_idx
  on public.rim_mcp_tokens(owner_id)
  where revoked_at is null;

alter table public.rim_mcp_tokens enable row level security;
revoke all on table public.rim_mcp_tokens from public, anon, authenticated;
grant select, insert, update, delete on table public.rim_mcp_tokens to service_role;

-- The MCP Edge Function authenticates a token first, derives owner_id from
-- that credential, and then uses this service-role-only RPC. No caller can
-- supply an arbitrary owner through MCP arguments.
create or replace function public.rim_commit_project_revision_for_owner(
  p_owner_id uuid,
  p_name text,
  p_sha256 text,
  p_bytes bigint,
  p_storage_path text,
  p_expected_revision uuid default null
) returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_revision uuid;
  v_rows integer;
begin
  if p_owner_id is null then raise exception 'owner required'; end if;
  if p_name !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\\.rimanim$' or position('..' in p_name) > 0 then
    raise exception 'invalid project name';
  end if;
  if p_sha256 !~ '^[0-9a-f]{64}$' or p_bytes < 1 or p_bytes > 5242880 then
    raise exception 'invalid project integrity metadata';
  end if;
  if p_storage_path <> p_owner_id::text || '/' || p_name || '/' || p_sha256 then
    raise exception 'invalid storage namespace';
  end if;

  insert into public.rim_project_revisions(owner_id,name,sha256,bytes,storage_path)
  values(p_owner_id,p_name,p_sha256,p_bytes,p_storage_path)
  on conflict(owner_id,name,sha256) do update set sha256=excluded.sha256
  returning id into v_revision;

  if p_expected_revision is null then
    insert into public.rim_project_heads(owner_id,name,revision_id)
    values(p_owner_id,p_name,v_revision)
    on conflict(owner_id,name) do nothing;
  else
    update public.rim_project_heads
       set revision_id=v_revision, updated_at=now()
     where owner_id=p_owner_id and name=p_name and revision_id=p_expected_revision;
  end if;

  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'project revision conflict'; end if;
  return v_revision;
end;
$$;

revoke all on function public.rim_commit_project_revision_for_owner(uuid,text,text,bigint,text,uuid)
  from public, anon, authenticated;
grant execute on function public.rim_commit_project_revision_for_owner(uuid,text,text,bigint,text,uuid)
  to service_role;

comment on table public.rim_mcp_tokens is
  'Hashed, revocable personal MCP bearer tokens. Accessible only to service_role.';
