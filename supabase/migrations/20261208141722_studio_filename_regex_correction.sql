-- Replace ambiguous backslash escaping with a bracketed literal dot in all .rimanim checks.
begin;
alter table public.rim_project_revisions drop constraint if exists rim_project_revisions_name_check;
alter table public.rim_project_revisions
  add constraint rim_project_revisions_name_check
  check (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}[.]rimanim$' and position('..' in name) = 0);

alter table public.rim_project_heads drop constraint if exists rim_project_heads_name_check;
alter table public.rim_project_heads
  add constraint rim_project_heads_name_check
  check (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}[.]rimanim$' and position('..' in name) = 0);

create or replace function public.rim_commit_project_revision(
  p_name text, p_sha256 text, p_bytes bigint, p_storage_path text,
  p_expected_revision uuid default null
) returns uuid
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_user uuid := auth.uid();
  v_revision uuid;
  v_rows integer;
begin
  if v_user is null then raise exception 'authentication required'; end if;
  if p_name !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}[.]rimanim$'
     or position('..' in p_name) > 0 then
    raise exception 'invalid project name';
  end if;
  if p_sha256 !~ '^[0-9a-f]{64}$'
     or p_bytes is null or p_bytes < 1 or p_bytes > 67108864 then
    raise exception 'invalid project integrity metadata';
  end if;
  if p_storage_path is distinct from v_user::text || '/' || p_name || '/' || p_sha256 then
    raise exception 'invalid storage namespace';
  end if;

  insert into public.rim_project_revisions(owner_id,name,sha256,bytes,storage_path)
  values(v_user,p_name,p_sha256,p_bytes,p_storage_path)
  on conflict(owner_id,name,sha256) do nothing;

  select id into v_revision
    from public.rim_project_revisions
   where owner_id=v_user and name=p_name and sha256=p_sha256;
  if v_revision is null then raise exception 'project revision could not be resolved'; end if;

  if p_expected_revision is null then
    insert into public.rim_project_heads(owner_id,name,revision_id)
    values(v_user,p_name,v_revision)
    on conflict(owner_id,name) do nothing;
  else
    update public.rim_project_heads
       set revision_id=v_revision, updated_at=now()
     where owner_id=v_user and name=p_name and revision_id=p_expected_revision;
  end if;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'project revision conflict'; end if;
  return v_revision;
end $$;
revoke all on function public.rim_commit_project_revision(text,text,bigint,text,uuid) from public, anon, authenticated;
grant execute on function public.rim_commit_project_revision(text,text,bigint,text,uuid) to authenticated;
commit;
