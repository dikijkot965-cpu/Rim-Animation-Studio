-- RIM Studio database integrity hardening: revision ownership, queue bounds and terminal-state invariants.
begin;

alter table public.rim_project_revisions
  add constraint rim_project_revisions_owner_name_id_key unique (owner_id, name, id);

alter table public.rim_project_heads
  drop constraint if exists rim_project_heads_revision_id_fkey;
alter table public.rim_project_heads
  add constraint rim_project_heads_revision_owner_fkey
  foreign key (owner_id, name, revision_id)
  references public.rim_project_revisions(owner_id, name, id)
  on delete cascade;

alter table public.rim_project_heads
  add constraint rim_project_heads_name_check
  check (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\\.rimanim$' and position('..' in name) = 0);

create index if not exists rim_project_heads_revision_owner_idx
  on public.rim_project_heads(owner_id, name, revision_id);

alter table public.rim_render_jobs
  add constraint rim_render_jobs_project_id_check
  check (project_id ~ '^[A-Za-z0-9._-]{1,120}$' and position('..' in project_id) = 0),
  add constraint rim_render_jobs_scene_id_check
  check (scene_id ~ '^[A-Za-z0-9._-]{1,120}$' and position('..' in scene_id) = 0),
  add constraint rim_render_jobs_idempotency_key_check
  check (length(idempotency_key) between 1 and 200),
  add constraint rim_render_jobs_priority_check
  check (priority between -1000 and 1000),
  add constraint rim_render_jobs_payload_object_check
  check (jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 65536),
  add constraint rim_render_jobs_result_object_check
  check (result is null or (jsonb_typeof(result) = 'object' and octet_length(result::text) <= 16384)),
  add constraint rim_render_jobs_error_code_length_check
  check (error_code is null or length(error_code) <= 80),
  add constraint rim_render_jobs_error_message_length_check
  check (error_message is null or length(error_message) <= 2000),
  add constraint rim_render_jobs_terminal_timestamp_check
  check (
    (status in ('succeeded','failed','cancelled') and completed_at is not null)
    or
    (status in ('queued','leased','running') and completed_at is null)
  );

create or replace function public.rim_fail_render_job(
  p_job_id uuid, p_lease_token uuid, p_error_code text, p_error_message text
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_updated integer;
begin
  update public.rim_render_jobs
     set status = case when attempts < max_attempts then 'queued' else 'failed' end,
         progress = case when attempts < max_attempts then 0 else progress end,
         error_code = left(regexp_replace(coalesce(nullif(p_error_code, ''), 'WORKER_ERROR'), '[^A-Za-z0-9_]+', '_', 'g'), 80),
         error_message = left(coalesce(nullif(btrim(p_error_message), ''), 'Worker failed without details'), 2000),
         completed_at = case when attempts < max_attempts then null else now() end,
         updated_at = now(),
         lease_expires_at = null,
         lease_token = null,
         worker_id = null
   where id = p_job_id
     and lease_token = p_lease_token
     and status in ('leased','running')
     and lease_expires_at > now();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end $$;

create or replace function public.rim_finish_render_job(
  p_job_id uuid, p_lease_token uuid, p_result jsonb
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_updated integer;
begin
  if p_result is null or jsonb_typeof(p_result) <> 'object'
     or octet_length(p_result::text) > 16384 then
    raise exception 'invalid render result metadata';
  end if;
  update public.rim_render_jobs
     set status = 'succeeded',
         result = p_result,
         progress = 100,
         error_code = null,
         error_message = null,
         completed_at = now(),
         updated_at = now(),
         lease_expires_at = null,
         lease_token = null,
         worker_id = null
   where id = p_job_id
     and lease_token = p_lease_token
     and status in ('leased','running')
     and lease_expires_at > now();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end $$;

revoke all on function public.rim_fail_render_job(uuid,uuid,text,text) from public, anon, authenticated;
revoke all on function public.rim_finish_render_job(uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.rim_fail_render_job(uuid,uuid,text,text) to service_role;
grant execute on function public.rim_finish_render_job(uuid,uuid,jsonb) to service_role;

commit;
