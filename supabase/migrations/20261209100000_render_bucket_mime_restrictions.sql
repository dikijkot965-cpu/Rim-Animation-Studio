-- Restrict the private render bucket to the two formats used by the Studio pipeline.
-- Browser frame uploads are image/png; the FFmpeg worker uploads video/mp4.
begin;

do $$
begin
  if not exists (select 1 from storage.buckets where id = 'rim-render-artifacts') then
    raise exception 'Required private bucket rim-render-artifacts does not exist';
  end if;
end
$$;

update storage.buckets
set allowed_mime_types = array['image/png', 'video/mp4']::text[]
where id = 'rim-render-artifacts';

commit;
