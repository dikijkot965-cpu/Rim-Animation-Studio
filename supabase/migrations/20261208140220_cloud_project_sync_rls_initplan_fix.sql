drop policy if exists rim_project_revisions_select_own on public.rim_project_revisions;
create policy rim_project_revisions_select_own on public.rim_project_revisions for select to authenticated using (owner_id = (select auth.uid()));

drop policy if exists rim_project_heads_select_own on public.rim_project_heads;
create policy rim_project_heads_select_own on public.rim_project_heads for select to authenticated using (owner_id = (select auth.uid()));
