-- Reject dot-only identifiers and constrain idempotency key characters at the database boundary.
begin;
alter table public.rim_render_jobs
  drop constraint if exists rim_render_jobs_project_id_check,
  drop constraint if exists rim_render_jobs_scene_id_check,
  drop constraint if exists rim_render_jobs_idempotency_key_check;

alter table public.rim_render_jobs
  add constraint rim_render_jobs_project_id_check
    check (project_id <> '.' and project_id ~ '^[A-Za-z0-9._-]{1,120}$' and position('..' in project_id) = 0),
  add constraint rim_render_jobs_scene_id_check
    check (scene_id <> '.' and scene_id ~ '^[A-Za-z0-9._-]{1,120}$' and position('..' in scene_id) = 0),
  add constraint rim_render_jobs_idempotency_key_check
    check (idempotency_key ~ '^[A-Za-z0-9._:-]{1,200}$');
commit;
