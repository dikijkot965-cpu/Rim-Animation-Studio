# RIM Studio — Supabase deployment state

Дата проверки: 2026-12-08

## Target project

- Supabase display name currently returned by the API: «Русский Императорский Мессенджер»
- Intended Studio label: «Студия»
- Project ref: `rmfjdzlybnuxywnqhcaj`
- Region: `eu-west-1`
- PostgreSQL: 17.11
- Organization plan: Free
- Status after restore: `ACTIVE_HEALTHY`
- API URL: `https://rmfjdzlybnuxywnqhcaj.supabase.co`

The project was selected explicitly by the owner. It was not replaced with the other project named «Императорский Мессенджер». The display-name update is still pending: the connected Supabase actions do not expose the Management API update-project operation. Supabase documents this as `PATCH /v1/projects/{ref}` with the `name` field; do not claim the rename until the API returns the new name.

## Existing resources preserved

The project contained a legacy `public.messages` table with 30 rows and a public `chat-photos` bucket containing 2 objects. They were not dropped, renamed, or modified. Keep these resources isolated from Studio code until an explicit cleanup/migration decision is made.

## Applied migrations

The database migration history was initially empty. The following migrations are now recorded:

1. `20261208135954_distributed_render_queue`
2. `20261208135956_cloud_project_sync`
3. `20261208140133_cloud_project_sync_invoker_hardening`
4. `20261208140156_cloud_project_sync_regex_fix`
5. `20261208140220_cloud_project_sync_rls_initplan_fix`
6. `20261208141507_studio_queue_revision_integrity`
7. `20261208141532_studio_filename_regex_correction`
8. `20261208142230_studio_queue_segment_validation`
9. `20261208182952_account_bound_mcp_tokens`

The queue table is protected by RLS and has no anon/authenticated table grants. Queue RPCs are executable by `service_role` only. The queue now has bounded identifiers and JSON payload/result sizes, constrained priority/error fields, and a terminal-state/completion-timestamp invariant. Retryable failures reset progress and return to `queued`; exhausted failures become terminal with `completed_at`.

Project revision metadata is owner-scoped by RLS; the revision writer is `SECURITY INVOKER`, with authenticated execution and no anon/public execution. A composite foreign key now ensures a project head can reference only a revision with the same owner and filename. Revision rows cannot be updated or deleted by authenticated clients. Filename validation uses a literal-dot pattern and rejects traversal-like double dots. Queue identifiers reject dot-only segments; idempotency keys are restricted to a bounded safe character set. Private buckets: `rim-projects` (64 MiB per object) and `rim-render-artifacts` (2 GiB per object). The render bucket MIME allowlist is restricted to `image/png` and `video/mp4`.

## Verification

- Project status: `ACTIVE_HEALTHY`.
- Migration history: all nine versions listed by Supabase.
- Filename validation: `episode.rimanim` accepted; names without the literal dot rejected; RPC definition verified to use the corrected pattern.
- Database transaction smoke test: retryable failure returned the job to `queued` with progress reset; exhausted retry became `failed` with a completion timestamp; invalid project identifiers were rejected.
- Revision integrity: composite owner/name/revision foreign key is active.
- Worker failure RPC: anon/authenticated execution denied; service_role execution granted.
- Edge Function `studio-render`: deployed and ACTIVE, version 4, JWT verification enabled. Cancellation now removes only the authenticated owner's validated source-frame sequence from private Storage in batches of at most 1,000 objects; repeated cancellation retries cleanup idempotently.
- Tables: `rim_render_jobs`, `rim_project_revisions`, `rim_project_heads` exist with RLS enabled.
- Queue transactional smoke test: claim → heartbeat → finish succeeded inside a rolled-back transaction; null lease duration was rejected.
- Revision RPC: verified `SECURITY INVOKER`, fixed `search_path`, anon execution denied, authenticated execution granted.
- Supabase advisors: Studio-owned RLS init-plan warnings and authenticated SECURITY DEFINER warning were eliminated. Remaining warning-level findings are on the untouched legacy `public.messages` table (duplicate permissive policies). Informational findings: the render queue intentionally has no client-facing RLS policies because it has no anon/authenticated table grants; two indexes are currently unused because Studio tables are empty.
- Edge Function `studio-render` now exposes authenticated enqueue, status and cancellation routes. It derives owner identity from a verified JWT, scopes idempotency keys per user, validates render paths and bounded render profiles, and keeps service-role access server-side.
- Cloud Sync panel now supports email/password sign-in and account creation through Supabase Auth; the session is persisted in browser local storage and refreshes automatically. A personal MCP key can be issued for Grok; only its SHA-256 hash is stored server-side and the key is revocable. Referenced Character DNA assets are transferred with immutable, revision-bound manifests, SHA-256 verification, per-file limits and a 256 MiB restore ceiling. No Auth users existed at the last database inspection, so the first real sign-up/sign-in and authenticated project upload/restore remain unverified.
- A browser-side `studioRenderTransport` client and automated contract tests are in `src/storage/studioRenderTransport.mjs` and `scripts/test-studio-render-transport.mjs`.
- `rim_mcp_tokens` has RLS enabled, no anon/authenticated table grants, and service_role-only access. The owner-scoped revision commit RPC is executable by service_role only; privilege checks returned anon=false, authenticated=false, service_role=true.

## Not yet live

- Create the first Studio Auth user and test email/password sign-in.
- Issue the first personal MCP key and test the complete create → authenticate → list projects → revoke cycle with a real user account.
- Complete the first Grok custom connector handshake and perform a real project read/write round trip.
- Real authenticated Cloud Sync push/pull and cross-session revision-conflict tests. Automated transport tests now cover revision-bound asset upload/download and corrupted-asset rejection; the real user-account round trip remains pending.
- Render frame upload and enqueue through `studio-render` with a real user JWT.
- Start at least one distributed worker with server-side service-role credentials; no worker replica is currently running. A scheduled GitHub Actions worker workflow now exists (15-minute cadence, 90-second idle shutdown, 55-minute process cap, 60-minute job cap). It skips scheduled runs cleanly until the two repository secrets `RIM_STUDIO_SUPABASE_URL` and `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY` are configured. The secrets' presence is not visible through the connected GitHub API.
- Verify worker claim, FFmpeg execution, artifact upload and MP4 retrieval end to end.
- Global Storage upload limit and TUS settings have not yet been verified against the Free-plan ceiling.
- Public MCP currently remains the lightweight Cloudflare analysis endpoint; this database deployment does not by itself deploy the full Node.js MCP or FFmpeg workers.


## Постоянный distributed MP4 worker

Docker image `services/render-worker/Dockerfile` теперь содержит оба режима:
- HTTP frame-ingest worker: стандартная команда `node services/render-worker/server.mjs`, порт 8788.
- Постоянный очередь-worker: команда `node services/render-worker/distributedRenderer.mjs` (или `npm run worker:distributed`), health endpoint на порту 8789.

Для постоянного режима в настройках контейнера задайте команду `node services/render-worker/distributedRenderer.mjs`, отключать healthcheck не нужно. Нужны переменные `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `RIM_RENDER_ARTIFACT_BUCKET=rim-render-artifacts`, `RIM_DISTRIBUTED_WORKER_ID`, `RIM_DISTRIBUTED_CONCURRENCY=1`, `RIM_RENDER_LEASE_SECONDS=90`. Секрет service-role key хранится только в secret manager хостинга. Контейнер должен работать постоянно, иметь restart-on-failure и outbound HTTPS; публичный ingress не требуется.

Образ и код worker можно проверить CI, но постоянный хостинг не создаётся GitHub runner-ом. После фактического запуска проверьте `GET /healthz` внутри контейнера, затем проведите реальное задание через MCP и убедитесь в `succeeded` и наличии MP4 в приватном bucket.


## Бесплатная автоматическая обработка очереди

Репозиторий `dikijkot965-cpu/Rim-Animation-Studio` публичный. Workflow `.github/workflows/studio-render-worker.yml` использует стандартный GitHub-hosted runner, запускается каждые 15 минут и поддерживает ручной запуск. В нём нет платного внешнего хостинга. Для активации владелец должен добавить repository Actions secrets `RIM_STUDIO_SUPABASE_URL` и `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`; секрет service-role используется только в runner. Пустая очередь приводит к остановке через 90 секунд, максимальная длительность одного процесса — 55 минут, GitHub job ограничен 60 минутами. Concurrency не допускает параллельного запуска нескольких плановых worker workflow. Планировщик GitHub может задерживать scheduled events, поэтому режим бесплатный и автоматический, но не гарантирует немедленный запуск или круглосуточную доступность.


Worker cleanup policy: after the queue confirms `succeeded`, the worker deletes the exact source PNG sequence; retryable failures retain frames. When a job is cancelled through the authenticated `studio-render` endpoint, the Edge Function removes that owner's source frames. Terminal failures and active-job cancellations are also cleaned up by the worker when it can observe the terminal state. If Storage deletion fails, the MP4/job state is not rolled back; the worker logs that private frames were retained.


## Политика удаления временных кадров

Миграция `20261209070945_render_artifacts_owner_delete_policy.sql` добавляет Storage DELETE policy только для `authenticated` и только для bucket `rim-render-artifacts`, когда первый сегмент пути равен `auth.uid()`. Она нужна браузеру для очистки частично загруженных PNG до создания render job. Политика не даёт пользователю удалять чужие файлы и не предоставляет доступ к service-role.

## Восстановление очистки кадров после сбоя

Миграция `20261209070535_render_source_cleanup_tracking.sql` добавляет nullable-маркер `rim_render_jobs.source_frames_cleaned_at` и частичный индекс по терминальным заданиям без маркера. Worker при старте проверяет до 50 заданий `succeeded` / `failed` / `cancelled`, повторно удаляет только точную последовательность кадров из проверенного owner/project/scene namespace и записывает маркер. Если worker завершился после `rim_finish_render_job`, но до очистки, следующий запуск восстановит удаление. Ошибка Storage не меняет уже подтверждённый результат MP4 и не выставляет маркер, поэтому очистка может быть повторена. Ошибка записи маркера также безопасна: повторное удаление тех же путей идемпотентно.


## Ограничение MIME типов render bucket

Миграция `20261209100352_render_bucket_mime_restrictions.sql` ограничивает приватный `rim-render-artifacts` двумя типами, используемыми конвейером: `image/png` для исходных кадров Canvas и `video/mp4` для готовых FFmpeg-артефактов. Bucket остаётся приватным; лимит объекта — 2 GiB. Ограничение MIME дополняет, но не заменяет проверку PNG signature/dimensions на worker и не делает содержимое доверенным только на основании заголовка.
