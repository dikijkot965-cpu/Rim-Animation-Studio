-- Private, immutable project revisions in Supabase Storage.
create extension if not exists pgcrypto;

insert into storage.buckets (id, name, public, file_size_limit)
values ('rim-projects', 'rim-projects', false, 67108864), ('rim-render-artifacts', 'rim-render-artifacts', false, 2147483648)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

create table if not exists public.rim_project_revisions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.rimanim$' and position('..' in name) = 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes between 1 and 67108864),
  storage_path text not null,
  created_at timestamptz not null default now(),
  unique(owner_id, name, sha256),
  unique(owner_id, storage_path)
);
create table if not exists public.rim_project_heads (
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  revision_id uuid not null references public.rim_project_revisions(id),
  updated_at timestamptz not null default now(),
  primary key(owner_id, name)
);
create index if not exists rim_project_revisions_owner_name_created_idx
  on public.rim_project_revisions(owner_id, name, created_at desc);

alter table public.rim_project_revisions enable row level security;
alter table public.rim_project_heads enable row level security;
revoke all on public.rim_project_revisions from anon, authenticated;
revoke all on public.rim_project_heads from anon, authenticated;
grant select on public.rim_project_revisions to authenticated;
grant select on public.rim_project_heads to authenticated;

do $$ begin
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='rim_project_revisions' and policyname='rim_project_revisions_select_own') then
    create policy rim_project_revisions_select_own on public.rim_project_revisions for select to authenticated using (owner_id = auth.uid());
  end if;
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='rim_project_heads' and policyname='rim_project_heads_select_own') then
    create policy rim_project_heads_select_own on public.rim_project_heads for select to authenticated using (owner_id = auth.uid());
  end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_policies where schemaname='storage' and tablename='objects' and policyname='rim_projects_select_own') then
    create policy rim_projects_select_own on storage.objects for select to authenticated using (bucket_id in ('rim-projects','rim-render-artifacts') and (storage.foldername(name))[1] = auth.uid()::text);
  end if;
  if not exists (select 1 from pg_policies where schemaname='storage' and tablename='objects' and policyname='rim_projects_insert_own') then
    create policy rim_projects_insert_own on storage.objects for insert to authenticated with check (bucket_id in ('rim-projects','rim-render-artifacts') and (storage.foldername(name))[1] = auth.uid()::text);
  end if;
end $$;

create or replace function public.rim_commit_project_revision(
  p_name text, p_sha256 text, p_bytes bigint, p_storage_path text, p_expected_revision uuid default null
) returns uuid language plpgsql security definer set search_path = pg_catalog, public
as $$
declare v_user uuid := auth.uid(); v_revision uuid; v_rows integer;
begin
  if v_user is null then raise exception 'authentication required'; end if;
  if p_name !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.rimanim$' or position('..' in p_name) > 0 then raise exception 'invalid project name'; end if;
  if p_sha256 !~ '^[0-9a-f]{64}$' or p_bytes < 1 or p_bytes > 67108864 then raise exception 'invalid project integrity metadata'; end if;
  if p_storage_path <> v_user::text || '/' || p_name || '/' || p_sha256 then raise exception 'invalid storage namespace'; end if;

  insert into public.rim_project_revisions(owner_id,name,sha256,bytes,storage_path)
  values(v_user,p_name,p_sha256,p_bytes,p_storage_path)
  on conflict(owner_id,name,sha256) do update set sha256=excluded.sha256
  returning id into v_revision;

  if p_expected_revision is null then
    insert into public.rim_project_heads(owner_id,name,revision_id)
    values(v_user,p_name,v_revision)
    on conflict(owner_id,name) do nothing;
  else
    update public.rim_project_heads set revision_id=v_revision, updated_at=now()
     where owner_id=v_user and name=p_name and revision_id=p_expected_revision;
  end if;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'project revision conflict'; end if;
  return v_revision;
end $$;

revoke all on function public.rim_commit_project_revision(text,text,bigint,text,uuid) from public, anon;
grant execute on function public.rim_commit_project_revision(text,text,bigint,text,uuid) to authenticated;
