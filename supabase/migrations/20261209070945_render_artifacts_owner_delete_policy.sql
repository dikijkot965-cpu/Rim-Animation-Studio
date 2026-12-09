-- Permit users to remove only their own temporary render artifacts.
-- This enables safe cleanup when browser-side frame preparation is cancelled or fails.
begin;

create policy "rim_render_artifacts_delete_own"
on storage.objects
for delete
to authenticated
using (
  bucket_id = 'rim-render-artifacts'
  and (storage.foldername(name))[1] = (auth.uid())::text
);

commit;
