# RIM Animation Studio — актуальный технический статус

**Срез:** 2026-12-11 · repository audit, OAuth permission hardening and distributed render status reconciliation  
**Версия:** 0.9.0 development snapshot  
**Основная ветка:** `main`  
**Срез HEAD при подготовке документа:** `84721c20a3c4ad3987b723bfd8c149ae5d1ad510`

> Документ заменяет устаревший срез от 2026-12-06. Наличие UI или исходного кода не считается доказательством производственной готовности: статус каждой подсистемы ниже отделяет реализованный код, автоматические проверки и непроверенные внешние зависимости.

## 1. Итоговый статус

RIM Animation Studio уже является работающим 2D-редактором с анимационным ядром, Character DNA/ригами, локальным и серверным рендерингом, облачной синхронизацией и MCP-инструментами.

**Это ещё не версия 1.0 и не полностью автономная AI animation factory.** Основной редактор пригоден для практической работы с текущими ограничениями. Полноценная удалённая работа нейросетей через полный Node MCP требует размещённого MCP/Worker сервера и настроенных секретов.

## 2. Реализованные возможности редактора

### Drawing Engine и сцены
- Canvas 2D: кисть, линия, прямоугольник, эллипс.
- Выбор, перемещение, дублирование и удаление объектов.
- Слои: видимость, блокировка, opacity и z-order.
- Несколько сцен, фон и параметры проекта.
- Scene/Camera controls: позиция, zoom, rotation и camera keyframes.
- Onion Skin с предыдущими и следующими кадрами.
- Импорт и экспорт проекта `.rimanim`, экспорт PNG-кадра.

### Timeline и Animation Engine
- Scrubbing, воспроизведение и управление кадрами.
- Ключевые кадры объектов, персонажей, поз и камеры.
- Перемещение ключей, удаление и easing: linear/ease-in/ease-out/ease-in-out.
- FK, двухкостный IK, ограничения суставов и интерполяция поз.
- Character transform keyframes и pose keyframes.
- Undo/redo с ограниченной историей.

### Character Studio
- Character DNA: описание, внешность, палитра, пропорции, аксессуары и ссылки на референсы.
- Character Lock с явной блокировкой/разблокировкой.
- Базовый humanoid skeleton, позы и rig overlay.
- Weighted mesh authoring: вершины, полигоны, bone influences и нормализация весов.
- Mesh QC: структурные ошибки, веса, ссылки на кости/вершины, вырожденная геометрия и самопересечения.

**Не следует путать это с завершённым профессиональным Character Studio:** ещё нет полного набора семантических частей тела/лица, facial rigging, multi-view model sheets, expression sheets и production-grade corrective deformations.

## 3. Формат проекта и хранение

- `.rimanim`, schemaVersion 1; runtime Zod validation.
- IndexedDB для локальных проектов и ассетов в текущем браузере.
- Локальное сохранение и автосохранение.
- Supabase Cloud Project Sync: регистрация/вход, ручная отправка и получение проекта, immutable revisions, SHA-256 и optimistic concurrency.
- JWT и refresh token хранятся в памяти интерфейса; service-role key не передаётся браузеру.
- Подтверждённая схема Supabase содержит 12 миграций; все 12 зарегистрированы в production migration history, включая durable source-frame cleanup tracking, owner-scoped Storage DELETE policy и allowlist MIME типов `image/png` / `video/mp4` для приватного render bucket.
- Edge Function `studio-render` развёрнута, JWT verification включена, версия 6. Она выполняет owner-authenticated enqueue/status/cancel и при отмене пытается удалить только исходные кадры пользователя; результат очистки фиксируется в `source_frames_cleaned_at`.

**Внешняя проверка Auth не завершена:** на момент последней проверки в Supabase не было пользовательских Auth-аккаунтов. Поэтому код регистрации/входа и полный живой цикл облачного рендера нельзя объявлять проверенными на реальном пользовательском аккаунте.

## 4. Рендеринг и экспорт

Доступны три разные линии исполнения:

1. **Browser WebM** — локальный экспорт с ограничениями браузера и устройства.
2. **FFmpeg Worker MP4** — PNG sequence из редактора передаётся отдельному Node.js worker, который кодирует H.264 MP4.
3. **Supabase Distributed Render** — редактор формирует PNG-кадры, последовательно загружает их в приватный bucket, создаёт durable queue job, опрашивает состояние, поддерживает отмену и получает временную signed URL готового MP4.

Распределённая очередь использует lease/heartbeat, ограничение попыток, idempotency, проверку namespace путей и worker-side проверку PNG-размеров. Worker умеет загружать результат в приватное хранилище.

**Операционные границы:**
- GitHub Actions worker запускается по расписанию каждые 5 минут и вручную; он использует бесплатный ephemeral runner публичного репозитория, автоматически останавливается после 90 секунд простоя и ограничен 55 минутами. Это пакетная обработка, не постоянно работающий сервер и не real-time SLA.
- Для непрерывной обработки очереди нужен отдельный постоянно работающий worker deployment. Бесплатный scheduled workflow обрабатывает очередь только при наличии repository secrets `RIM_STUDIO_SUPABASE_URL` и `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`; при их отсутствии cron-run корректно пропускает работу.
- Наличие workflow не подтверждает наличие секретов `RIM_STUDIO_SUPABASE_URL` и `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`; их наличие не было доступно для проверки. Секреты не запрашивались и не выводились в логи.
- Реальный authenticated Supabase render job ещё не был выполнен с пользовательской сессией.

## 5. MCP и взаимодействие с нейросетями

### Полный Node.js MCP server

`services/mcp-server/server.mjs` предоставляет **43 уникальных инструмента**, локальный stdio и stateless Streamable HTTP:
- чтение проектов, сцен, Character DNA и ревизий;
- создание и изменение Character DNA, явный Character Lock;
- создание/удаление экземпляров персонажей в сценах;
- создание и изменение слоёв, векторных объектов и ключевых кадров;
- управление camera, pose и transform keyframes;
- запись проекта с полной Zod-валидацией, SHA-256 optimistic concurrency и snapshot до изменения;
- восстановление предыдущей ревизии;
- headless SVG и MP4 rendering;
- управление локальными и Supabase render jobs;
- AI Director analysis, QC repair proposals и durable multi-stage task orchestration.

HTTP transport поддерживает раздельные Bearer credentials: read-only, write и optional admin. Полный Node MCP server **не развёрнут как постоянно работающий удалённый сервис**; Docker Compose и CI-контейнер не являются постоянным хостингом.

### Удалённый Supabase MCP endpoint

<badge color="success">ACTIVE · version 15 · personal MCP key / user JWT</badge>

`https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp`

Развёрнута Edge Function `studio-mcp`, которая поддерживает MCP JSON-RPC по HTTP POST и предоставляет 26 инструментов:
- project list/read/write и immutable revision list/restore;
- чтение сцен и Character DNA;
- создание/изменение Character DNA и Character Lock;
- добавление/удаление экземпляров персонажей в сценах;
- pose и transform keyframes.

Она использует существующие `rim_project_heads`, `rim_project_revisions` и приватный `rim-projects` bucket. Новых миграций и таблиц не создавалось. JWT проверяется gateway и повторно через `auth.getUser()`; запросы выполняются от имени пользователя с RLS. Service-role key не используется и не передаётся браузеру. Максимальный размер удалённого MCP проекта/запроса — 5 МиБ.

В Cloud Sync Panel добавлена кнопка **«Скопировать MCP-конфигурацию»**. Она копирует URL, публичный ключ и текущий access token; refresh token не копируется. Токен временный, поэтому после его обновления конфигурацию нужно скопировать заново.

**Ограничение:** удалённый Supabase MCP пока не выполняет headless rendering/FFmpeg. Он управляет проектами и персонажами; MP4 export остаётся в Studio/Node render pipeline. Полный удалённый Node MCP с 42 инструментами ещё требует постоянного хостинга.

### Публичный Cloudflare MCP endpoint

`https://rim-animation-mcp.dikijkot965.workers.dev/mcp` развёрнут и предоставляет три инструмента анализа:
- `studio_capabilities`;
- `studio_ai_director_plan`;
- `studio_quality_repair_plan`.

Это analysis-only endpoint: он не сохраняет проекты, не изменяет сцены и не запускает рендер.

### Что это означает на практике

Нейросеть с поддержкой remote MCP может подключиться к Supabase endpoint после входа в Studio и создания персонального MCP key. Она сможет читать и изменять проекты, сцены, персонажей, слои и drawing objects, управлять keyframes и создавать/проверять/отменять задания render queue в пределах 24 удалённых инструментов. Для headless MP4 и полного набора из 42 инструментов нужен Node MCP host или отдельное завершение remote render pipeline.

Аутентифицированный end-to-end тест пока не завершён: на момент последней проверки в Supabase не было Auth-пользователей. Поэтому deployment, JWT gate и код проверены, но реальную пользовательскую сессию необходимо проверить после создания первого аккаунта.

## 6. Проверки и подтверждённые результаты

Последний ранее подтверждённый полностью успешный комплексный CI:

- **Workflow #681:** [успешный запуск](https://github.com/dikijkot965-cpu/Rim-Animation-Studio/actions/runs/48250979021)
- **Проверенный commit:** `c90779c256a0e721b6980ca21f4cfd7e79034b91`
- **Текущий HEAD:** `84721c20a3c4ad3987b723bfd8c149ae5d1ad510`; проверка push workflow для этого SHA завершилась со статусом `cancelled`. Поэтому CI #681 не считается подтверждением текущего HEAD. Требуется новый полный запуск.
- Deno typecheck для Supabase remote MCP: PASS.
- Remote MCP core tests: PASS (project schema parity, user scoping, revisions, SHA-256, Character DNA lifecycle, lock and animation).
- Core/worker/MCP/browser pixel-diff tests: PASS.
- Chromium Canvas rendering и pixel-diff: PASS.
- TypeScript и production build: PASS.
- Docker images MCP и render worker: PASS.
- Контейнерный MCP endpoint: PASS.
- Реальный FFmpeg MP4 render из тестового проекта: PASS (CI fixture; это не подтверждает пользовательский cloud render).
- GitHub Pages deployment: PASS.

Созданы пять CI artifacts:
- production dist;
- source ZIP;
- browser pixel-diff report;
- MP4 первого тестового мультфильма;
- GitHub Pages artifact.

Supabase Edge Function `studio-mcp` развёрнута отдельно, version 7, `verify_jwt=false` на gateway, поскольку функция сама проверяет Supabase JWT либо хэш персонального MCP key до обработки запроса. Она использует server-side service role только после определения owner_id из проверенной личности. Таблица `rim_mcp_tokens` закрыта от anon/authenticated grants; service_role-only доступ подтверждён SQL-аудитом.

## 7. Что остаётся до RIM Animation Studio 1.0

### P0 — эксплуатационная готовность
1. Завершить CI на текущем HEAD и исправить возможные регрессии.
2. Создать тестовый Supabase Auth account и проверить реальный cloud sync + distributed render end-to-end.
3. Добавить два server-only GitHub Actions secrets и проверить первый scheduled/manual distributed worker запуск на реальном пользовательском render job.
4. Разместить полный Node MCP server и worker на доступном HTTPS-хосте либо выбрать другой подтверждённый способ постоянного размещения.
5. Подключить внешнюю нейросеть к полному MCP и пройти полный production smoke test с сохранением/восстановлением проекта.

### P1 — производственный редактор
1. Полноценный Character Studio: multi-view, части тела и лица, facial rig, expression/pose library.
2. Расширенный Drawing Engine: Bezier editing, raster brushes, masks, selection и сложные трансформации.
3. Завершённый Scene/Camera Studio и storyboard/shot sequencing.
4. Browser E2E на сенсорном вводе и мобильных браузерах.
5. Расширенные visual regression tests для сложных мешей, персонажей, камеры, прозрачности и композитинга.
6. Дальнейшее сокращение расхождений Canvas и Node renderer.

### P2 — AI production workflow
1. Проверяемый AI task runner, связывающий все стадии, а не только их учёт.
2. QC по визуальным сигнатурам персонажей, одежде, temporal consistency и сценам.
3. Revision-bound repair proposals с подтверждением изменений.
4. Повторяемый end-to-end тест: нейросеть создаёт/изменяет проект, запускает рендер, анализирует результат и исправляет ошибки.

Аудио и lip sync не включены в текущий 1.0 scope.

## 8. Протокол инженерной разработки

- Все изменения вносятся непосредственно в `main`; без дополнительных feature branches и PR.
- Перед записью сверять актуальный HEAD и blob SHA.
- Не переписывать работающие подсистемы без доказанной необходимости.
- Не менять схему `.rimanim` без миграций и тестов обратной совместимости.
- Не менять существующие данные RIM Messenger при работе со Studio.
- Не объявлять тест успешным до получения результата CI.
- В каждом отчёте различать: проанализировано, изменено, протестировано, закоммичено, опубликовано и осталось.
- Не заявлять, что удалённый MCP, Auth или worker работает, пока это не подтверждено реальным end-to-end тестом.
