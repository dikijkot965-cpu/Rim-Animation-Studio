-- RIM Animation Studio: durable multi-worker queue.
-- Apply with a privileged migration role. Workers use service-role credentials only.
create extension if not exists pgcrypto;

create table if not exists public.rim_render_jobs (
  id uuid primary key default gen_random_uuid(),
  project_id text not null,
  scene_id text not null,
  idempotency_key text not null unique,
  payload jsonb not null,
  status text not null default 'queued' check (status in ('queued','leased','running','succeeded','failed','cancelled')),
  priority integer not null default 0,
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 20),
  worker_id text,
  lease_token uuid,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  progress numeric(5,2) not null default 0 check (progress between 0 and 100),
  result jsonb,
  error_code text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz
);
create index if not exists rim_render_jobs_claim_idx on public.rim_render_jobs(status, priority desc, created_at) where status in ('queued','leased','running');
create index if not exists rim_render_jobs_lease_idx on public.rim_render_jobs(lease_expires_at) where status in ('leased','running');
alter table public.rim_render_jobs enable row level security;
revoke all on public.rim_render_jobs from anon, authenticated;
grant select, insert, update on public.rim_render_jobs to service_role;

create or replace function public.rim_claim_render_job(p_worker_id text, p_lease_seconds integer default 90)
returns setof public.rim_render_jobs language plpgsql security definer set search_path = pg_catalog, public
as $$
declare v_job public.rim_render_jobs;
begin
  if p_worker_id is null or length(p_worker_id) < 3 or length(p_worker_id) > 120 then raise exception 'invalid worker id'; end if;
  if p_lease_seconds is null or p_lease_seconds < 15 or p_lease_seconds > 600 then raise exception 'invalid lease duration'; end if;
  update public.rim_render_jobs set status='failed', error_code='LEASE_EXHAUSTED', error_message='Worker lease expired after maximum attempts', completed_at=now(), updated_at=now(), lease_token=null, lease_expires_at=null, worker_id=null
   where status in ('leased','running') and lease_expires_at <= now() and attempts >= max_attempts;
  select * into v_job from public.rim_render_jobs
   where (status = 'queued' or (status in ('leased','running') and lease_expires_at < now()))
     and attempts < max_attempts
   order by priority desc, created_at asc
   for update skip locked limit 1;
  if not found then return; end if;
  update public.rim_render_jobs set status='leased', worker_id=p_worker_id,
    lease_token=gen_random_uuid(), lease_expires_at=now() + make_interval(secs => p_lease_seconds),
    heartbeat_at=now(), attempts=attempts+1, updated_at=now(), started_at=coalesce(started_at,now())
   where id=v_job.id returning * into v_job;
  return next v_job;
end $$;

create or replace function public.rim_heartbeat_render_job(p_job_id uuid, p_lease_token uuid, p_progress numeric default null, p_lease_seconds integer default 90)
returns boolean language plpgsql security definer set search_path = pg_catalog, public
as $$
declare v_updated integer;
begin
  if p_lease_seconds is null or p_lease_seconds < 15 or p_lease_seconds > 600 then raise exception 'invalid lease duration'; end if;
  update public.rim_render_jobs set status='running', heartbeat_at=now(),
    lease_expires_at=now() + make_interval(secs => p_lease_seconds),
    progress=coalesce(p_progress,progress), updated_at=now()
   where id=p_job_id and lease_token=p_lease_token and status in ('leased','running') and lease_expires_at > now();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end $$;

create or replace function public.rim_finish_render_job(p_job_id uuid, p_lease_token uuid, p_result jsonb)
returns boolean language plpgsql security definer set search_path = pg_catalog, public
as $$
declare v_updated integer;
begin
  update public.rim_render_jobs set status='succeeded', result=p_result, progress=100,
    completed_at=now(), updated_at=now(), lease_expires_at=null, lease_token=null
   where id=p_job_id and lease_token=p_lease_token and status in ('leased','running') and lease_expires_at > now();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end $$;

create or replace function public.rim_fail_render_job(p_job_id uuid, p_lease_token uuid, p_error_code text, p_error_message text)
returns boolean language plpgsql security definer set search_path = pg_catalog, public
as $$
declare v_updated integer;
begin
  update public.rim_render_jobs set status=case when attempts < max_attempts then 'queued' else 'failed' end,
    error_code=left(p_error_code,80), error_message=left(p_error_message,2000),
    updated_at=now(), lease_expires_at=null, lease_token=null, worker_id=null
   where id=p_job_id and lease_token=p_lease_token and status in ('leased','running') and lease_expires_at > now();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end $$;

revoke all on function public.rim_claim_render_job(text,integer) from public, anon, authenticated;
revoke all on function public.rim_heartbeat_render_job(uuid,uuid,numeric,integer) from public, anon, authenticated;
revoke all on function public.rim_finish_render_job(uuid,uuid,jsonb) from public, anon, authenticated;
revoke all on function public.rim_fail_render_job(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.rim_claim_render_job(text,integer) to service_role;
grant execute on function public.rim_heartbeat_render_job(uuid,uuid,numeric,integer) to service_role;
grant execute on function public.rim_finish_render_job(uuid,uuid,jsonb) to service_role;
grant execute on function public.rim_fail_render_job(uuid,uuid,text,text) to service_role;
