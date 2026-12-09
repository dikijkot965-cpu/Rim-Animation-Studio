-- Allow immutable .rimanim snapshots in the durable render queue.
-- The project file itself remains capped at 5 MiB; JSONB text escaping and
-- queue metadata require headroom above the source file size.
begin;

alter table public.rim_render_jobs
  drop constraint if exists rim_render_jobs_payload_object_check;

alter table public.rim_render_jobs
  add constraint rim_render_jobs_payload_object_check
  check (
    jsonb_typeof(payload) = 'object'
    and octet_length(payload::text) <= 12582912
  );

comment on constraint rim_render_jobs_payload_object_check on public.rim_render_jobs is
  'Bounds queued render payloads to 12 MiB; supports validated immutable .rimanim snapshots for trusted server-side rendering.';

commit;
