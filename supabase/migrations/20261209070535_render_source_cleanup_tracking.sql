-- Track terminal render source-frame cleanup so workers can recover after crashes.
begin;

alter table public.rim_render_jobs
  add column if not exists source_frames_cleaned_at timestamptz;

create index if not exists rim_render_jobs_source_cleanup_idx
  on public.rim_render_jobs(completed_at)
  where status in ('succeeded','failed','cancelled')
    and source_frames_cleaned_at is null;

comment on column public.rim_render_jobs.source_frames_cleaned_at is
  'Set only after the worker or authenticated cancellation endpoint confirms removal of all source PNG frames.';

commit;
