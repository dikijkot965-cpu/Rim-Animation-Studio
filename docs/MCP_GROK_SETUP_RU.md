# RIM Studio — подключение Grok через персональный MCP

## Результат

RIM Studio использует один Supabase Auth аккаунт для облачных проектов и управления персональными MCP-ключами. Для Grok выпускается отдельный долговременный bearer key вида `rim_mcp_…`. Он привязан к конкретному `owner_id`, не зависит от короткого срока жизни пользовательского JWT и может быть отозван в интерфейсе Studio.

**Endpoint**

`https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp`

Транспорт: stateless MCP over HTTP, JSON-RPC 2.0. Для каждого запроса нужны `apikey` и `Authorization: Bearer <personal-mcp-key>`.

## Регистрация в Studio

1. Откройте RIM Studio.
2. Нажмите **«Аккаунт · AI»** в верхней панели.
3. Откройте вкладку **«Регистрация»**.
4. Введите email и пароль и нажмите **«Создать аккаунт»**.
5. Если включено подтверждение email, подтвердите адрес по письму и вернитесь во вкладку **«Вход»**.
6. Войдите. Сессия сохраняется в локальном хранилище браузера и автоматически обновляется через refresh token.
7. В блоке **«Подключить Grok через MCP»** нажмите **«Создать персональный ключ Grok»**.
8. Скопируйте показанный ключ. Он отображается только один раз; сервер сохраняет только SHA-256 хеш.
9. Если ключ потерян, создайте новый. Старый можно отозвать в списке ключей.

URL проекта и publishable key встроены в сборку Studio. Пользователю не нужно создавать или вводить отдельный Supabase проект.

## Grok app / Remote MCP connector

В Grok откройте [grok.com/connectors](https://grok.com/connectors) → **New Connector** → **Custom**:

- Server URL: endpoint выше.
- Authentication: Bearer token — персональный ключ `rim_mcp_…`, созданный в Studio.
- Дополнительный HTTP header: `apikey` со значением publishable key, встроенным в Studio.

Сохраните подключение. После этого попросите Grok вызвать `studio_list_projects`. Затем можно поручать ему читать и изменять проекты этого аккаунта.

## Grok CLI

Нажмите **«Конфигурация Grok CLI»** в Studio и вставьте скопированный `mcpServers` JSON в совместимый MCP config Grok. Он содержит endpoint, publishable key и персональный MCP bearer key.

Либо используйте команду, заменив `<PERSONAL_MCP_KEY>` ключом из Studio:

```bash
grok mcp add --transport http rim-studio https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp --header "apikey: sb_publishable_SedZKtuQpklpAAYanh_1HA_HN-JgVQc" --header "Authorization: Bearer <PERSONAL_MCP_KEY>"
```

## Ключи и безопасность

- Ключи создаются только после проверки пользовательской Supabase-сессии.
- Сырой ключ показывается только при выпуске; в БД находится только SHA-256 хеш.
- До пяти активных ключей на аккаунт. У каждого есть имя, дата создания и время последнего использования.
- Ключ можно отозвать из Studio. Отзыв блокирует последующие MCP-запросы с этим ключом.
- Выход из Studio очищает локальную пользовательскую сессию, но не отзывает отдельный ключ Grok. Это позволяет Grok продолжать работу; при необходимости ключ отзывается отдельно.
- Не отправляйте ключ в публичные чаты, GitHub или сторонние сайты.
- Service-role key остаётся только в Edge Function и никогда не передаётся браузеру или Grok.

## Архитектура изоляции

1. Edge Function проверяет пользовательский JWT при выпуске, просмотре и отзыве ключей.
2. MCP-запрос с `rim_mcp_…` хешируется; запись ключа ищется среди неотозванных credentials.
3. `owner_id` берётся только из найденной записи БД, а не из аргументов модели.
4. Внутренние операции используют server-side Supabase client, но каждый запрос к project heads/revisions фильтруется по этому `owner_id`; Storage paths также проверяются на соответствие владельцу и имени проекта.
5. Запись ревизии выполняется отдельной SECURITY DEFINER RPC, доступной только `service_role`, с явной проверкой owner, filename, SHA-256, размера и optimistic revision.
6. Таблица MCP-ключей не доступна ролям `anon` и `authenticated`; доступ к ней есть только у серверного `service_role`.

## Доступные remote tools

Supabase Edge MCP публикует 26 инструментов для чтения/записи проектов, Character DNA, слоёв, векторных объектов и ключевых кадров объектов/камеры. Два ключевых инструмента production video workflow — `studio_validate_video_export` и `studio_enqueue_scene_render`. Полное изменение документа доступно через `studio_write_project`; точечные операции имеют отдельные схемы и проверки. Все записи используют актуальный SHA-256 и optimistic concurrency.

Полный локальный Node.js MCP в `services/mcp-server/server.mjs` имеет более широкий набор инструментов, включая motion clips, durable tasks и рендеринг. Он не подключается к Grok напрямую: для этого потребуется отдельное развёртывание Node MCP и проверка полного production pipeline.

## Production rendering — отдельная граница

Удалённый Edge MCP не исполняет Node.js/FFmpeg внутри себя: он проверяет владение облачным проектом, фиксирует неизменяемый snapshot `.rimanim` в Supabase render queue и возвращает `jobId`. Отдельный доверенный Node.js/FFmpeg worker забирает задание, повторно проверяет SHA-256 и схему, самостоятельно растеризует PNG-кадры и собирает MP4. Для режима `studio_enqueue_scene_render` браузерная подготовка и загрузка PNG не нужны; старый `studio_enqueue_render` остаётся совместимым режимом для уже загруженных кадров. Сквозной путь **Grok → изменение .rimanim → очередь → headless renderer → FFmpeg → signed MP4 URL** реализован в коде и Edge MCP, но его реальный пользовательский E2E считается подтверждённым только после успешного задания с подключённым аккаунтом и работающим worker.

Cloudflare Containers для подключённого аккаунта недоступны без Workers Paid plan; платное развёртывание без согласования не выполнялось. GitHub Actions worker остаётся временным способом запуска и требует серверных repository secrets.

## Проверки

- Edge Function `studio-mcp`: ACTIVE; endpoint проверяет credentials внутри функции.
- MCP tools: 26, включая редактирование проекта, Character DNA, слои, keyframes и управление очередью MP4 render (enqueue/status/cancel).
- Migration `account_bound_mcp_tokens`: таблица ключей и owner-scoped commit RPC.
- CI должен подтвердить Deno typecheck, unit/integration tests, build и production image smoke tests.
- Практический Grok E2E требует создать первый пользовательский аккаунт, выпустить ключ и выполнить тестовое чтение/изменение проекта.


## MCP → MP4: управление заданием

В удалённый MCP добавлены owner-scoped инструменты управления рендером:
- `studio_enqueue_render` — поставить задание для уже загруженных PNG-кадров. `inputPrefix` и `outputPrefix` обязаны находиться внутри namespace `<ownerId>/<projectId>/<sceneId>/...`.
- `studio_get_render_job` — получить статус и результат только своего задания; при успешном рендере MCP выдаёт временную signed URL (1 час) только для MP4 в namespace владельца.
- `studio_cancel_render_job` — отменить queued/leased/running задание только своего аккаунта.

Ключ идемпотентности автоматически привязывается к owner ID. Чужой namespace и повторное использование ключа с другим payload отклоняются. `studio_enqueue_render` — совместимый режим для уже загруженных PNG. Для полного Grok→MP4 используйте `studio_enqueue_scene_render`: он передаёт неизменяемый snapshot `.rimanim` доверенному Node.js worker, который сам создаёт PNG-кадры и запускает FFmpeg.


## Дополнительные гарантии distributed worker

- Внутренние методы чтения и отмены задания поддерживают явный owner filter по `payload.ownerId`. Если задание не принадлежит владельцу, метод возвращает только общий ответ «not found», не раскрывая чужие метаданные.
- Worker отклоняет одинаковые input/output prefixes и storage path segments с управляющими символами или небезопасными символами.
- Эти проверки дополняют owner-scoped проверки Edge MCP; они не заменяют реальный тест с двумя разными пользовательскими аккаунтами.


## Первый ролик: проверяемый рабочий сценарий

### Что Grok может сделать через удалённый MCP

Удалённый MCP позволяет Grok создать и изменить облачный `.rimanim`: проект, Character DNA, слои, векторные объекты, transform/pose/camera keyframes. Новый read-only инструмент `studio_validate_video_export` проверяет конкретную сцену перед экспортом и возвращает:
- валидность разрешения, FPS и длительности;
- количество видимых слоёв, объектов и персонажей;
- количество ключевых кадров объекта, персонажей и камеры;
- блокирующие ошибки и предупреждения;
- актуальный SHA-256 ревизии и следующий шаг экспорта.

Пример аргументов инструмента:

```json
{
  "name": "grok-first-video.rimanim",
  "sceneId": "scene-1"
}
```

### Готовый запрос для Grok

После подключения RIM Studio MCP отправьте Grok:

> Создай в RIM Animation Studio мой первый законченный короткий мультфильм длительностью 5 секунд, 1920×1080, 24 FPS. Работай через доступные инструменты RIM Studio MCP, а не просто описывай будущую работу. Сначала проверь мои проекты; создай новый проект `grok-first-video.rimanim`, если его ещё нет. Сделай одну сцену на 120 кадров с понятными началом, действием и финалом. Используй выразительный фон и несколько векторных объектов на отдельных слоях; добавь минимум два движения, используя ключевые кадры в начале, середине и конце, и плавные easing-кривые. Сохраняй единый стиль и не создавай пустые/невидимые слои. После каждого изменения перечитывай актуальный SHA-256 и передавай его в следующую операцию. Не перезаписывай проект устаревшей ревизией. В конце вызови `studio_validate_video_export` для этой сцены. Если есть blockers — исправь их и повтори проверку. Затем вызови `studio_enqueue_scene_render` с именем проекта, sceneId, последним expectedSha256 и уникальным idempotencyKey. Сохрани возвращённый jobId и опрашивай `studio_get_render_job` до `succeeded`, `failed` или `cancelled`; при succeeded передай пользователю реальную `download.url`. Если очередь долго остаётся queued — проверь доступность worker. В отчёте укажи профиль, SHA-256, число кадров, статус и warnings. Не утверждай, что MP4 готов, пока не получишь реальный успешный результат и ссылку на файл.

### Как получить MP4 после работы Grok

1. В Grok дождитесь, пока `studio_get_render_job({jobId})` вернёт статус `succeeded`.
2. Откройте поле `download.url` из ответа MCP — это временная signed URL на готовый MP4/H.264. Grok может передать эту ссылку напрямую; открывать редактор и повторно экспортировать сцену не требуется.
3. Если задание остаётся `queued`, worker пока не забрал его. Проверьте запуск GitHub Actions workflow **RIM Studio Distributed Render Worker** и наличие двух серверных Actions secrets.
4. Если вы хотите проверить или доработать результат визуально, откройте RIM Studio, войдите в тот же аккаунт и загрузите последнюю облачную ревизию через **«Аккаунт · AI» → Cloud Project Sync**. Это необязательный этап, а не часть прямого серверного экспорта.

### Что необходимо для реального экспорта

- В RIM Studio создан аккаунт и выдан персональный Grok MCP key.
- Grok connector подключён к активному Edge MCP endpoint с publishable key в `apikey` и персональным ключом в Bearer.
- В том же аккаунте существует облачный `.rimanim` проект с нужной сценой; Grok должен передавать последний SHA-256 ревизии.
- В GitHub Actions настроены серверные secrets `RIM_STUDIO_SUPABASE_URL` и `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`, либо работает доверенный distributed worker.
- Применены актуальные Supabase migrations, приватный bucket `rim-render-artifacts` существует и его лимиты допускают выбранный профиль.
- Браузерная Supabase-сессия не нужна для прямого `studio_enqueue_scene_render`; она нужна только для ручной работы в редакторе и совместимого PNG-upload workflow.

**Старое ограничение снято:** браузерная загрузка PNG остаётся поддерживаемым резервным режимом через `studio_enqueue_render`, но для первого видео она больше не нужна. Новый `studio_enqueue_scene_render` передаёт актуальный облачный snapshot напрямую worker. Worker сверяет SHA-256 исходного JSON, валидирует схему проекта и профиль, строит кадры headless rasterizer и кодирует MP4 через FFmpeg. Для работы требуется активный distributed worker.


## Автономный серверный MP4 без браузера

Новая команда `studio_enqueue_scene_render` устраняет прежнюю ручную стадию подготовки PNG в редакторе. Grok передаёт имя проекта, сцену, ожидаемый SHA-256 и ключ идемпотентности. MCP сам формирует приватный outputPrefix внутри namespace владельца, поэтому Grok не должен знать или передавать ID пользователя. MCP перечитывает текущую облачную ревизию, проверяет SHA-256, схему, размеры, FPS и длительность, затем помещает неизменяемый исходный JSON-снимок проекта в очередь. Worker сверяет digest снимка, повторно валидирует схему, рендерит PNG-кадры через общий headless rasterizer RIM Studio, после чего FFmpeg кодирует MP4/H.264 и загружает его в приватный bucket.

Пример последовательности:
1. `studio_read_project({name})` — получить `project.id`, `sha256` и сцену.
2. `studio_validate_video_export({name, sceneId})` — проверить готовность.
3. `studio_enqueue_scene_render({name, sceneId, expectedSha256, idempotencyKey})` — поставить серверный рендер. Приватный output path формируется на сервере из authenticated owner ID; Grok не должен передавать ID пользователя или storage path.
4. `studio_get_render_job({jobId})` — опрашивать до `succeeded`; успешный ответ содержит временный `download.url`.
5. Если статус `queued` долго не меняется, проверьте запуск GitHub Actions worker и наличие серверных secrets.

Worker повторно проверяет project schema, совпадение ID проекта/сцены, SHA-256-формат, render profile и ограничение 5 MiB для snapshot. Рендер идёт в отдельный lease workspace; исходные PNG не требуются, а cleanup не пытается удалять несуществующие frame uploads. MP4 создаётся только доверенным worker с серверным service-role secret; Grok не получает этот секрет.
