# RIM Animation Studio — MCP и восстановление очереди

## MCP server

Отдельный Node.js MCP-сервер расположен в `services/mcp-server/server.mjs`. Он поддерживает два транспорта JSON-RPC 2.0 / MCP protocol version `2025-03-26`: локальный stdio и stateless Streamable HTTP. Реализация не требует отдельной SDK runtime dependency.
HTTP режим stateless и JSON-only: принимает POST `/mcp`, отвечает JSON, не создаёт MCP sessions и не реализует GET/SSE streaming; GET/DELETE `/mcp` явно возвращают 405. На каждый tools/call аргументы рекурсивно проверяются по опубликованной JSON Schema (типы, required, enum, диапазоны, строки, массивы и запрет дополнительных полей), до вызова бизнес-логики. HTTP-ответы MCP содержат `MCP-Protocol-Version`; запросы защищены Bearer token и точным Origin allowlist.

Запуск из корня репозитория:

```bash
npm run mcp
```

Переменные окружения:

- `RIM_MCP_TRANSPORT` — `stdio` (по умолчанию) или `http` для stateless Streamable HTTP.
- `RIM_MCP_TOKEN` — необязательный admin Bearer secret с полным доступом (не короче 32 символов).
- `RIM_MCP_READ_TOKEN` — отдельный read-only Bearer secret; доступен только набор инструментов чтения/анализа.
- `RIM_MCP_WRITE_TOKEN` — отдельный write Bearer secret для операций изменения проектов и запуска/отмены рендера; генерируется независимо от read/admin.
- Все заданные токены должны быть не короче 32 символов и попарно различаться. Достаточно настроить read и write; admin-токен необязателен. Compose передаёт все три переменные, но не требует admin credential.
- `RIM_MCP_ALLOWED_ORIGINS` — точные browser origins через запятую; без wildcard.
- `PORT` / `RIM_MCP_PORT` и `HOST` — bind-параметры HTTP сервера.
- `RIM_PROJECT_DIR` — каталог проектов `.rimanim` (по умолчанию `./projects`).
- `RIM_RENDER_WORKER_URL` — базовый HTTPS URL Render Worker.
- `RIM_RENDER_TOKEN` — Bearer token Worker; не записывается в проекты.

### Инструменты MCP

| Tool | Назначение |
|---|---|
| `studio_list_projects` | список файлов проектов |
| `studio_project_summary` | сводка проекта и счётчики сущностей |
| `studio_read_project` | чтение проекта и SHA-256 для optimistic concurrency |
| `studio_read_scene` | чтение сцены по ID |
| `studio_read_character` | чтение Character DNA по ID |
| `studio_create_character_dna` | создание нового Character DNA с полной проверкой схемы |
| `studio_add_character_to_scene` | добавление Character DNA в сцену как отдельного анимируемого экземпляра |
| `studio_remove_character_instance` | удаление экземпляра из сцены без удаления Character DNA |
| `studio_update_character_dna` | обновление разблокированного Character DNA с полной Zod-валидацией и snapshot |
| `studio_set_character_lock` | явная блокировка/разблокировка Character DNA с проверкой ожидаемого состояния |
| `studio_create_layer` | создание слоя в существующей сцене без замены других слоёв |
| `studio_create_drawing_object` | создание rect/ellipse/path в незаблокированном слое |
| `studio_update_drawing_object` | точечное изменение геометрии и стиля существующего объекта |
| `studio_upsert_object_keyframe` | добавление или явная замена одного ключа объекта без изменения соседних |
| `studio_upsert_character_pose_keyframe` | pose keyframe с проверкой костей и углов; дизайн-lock не запрещает анимацию |
| `studio_upsert_character_transform_keyframe` | transform keyframe персонажа; дизайн-lock не запрещает анимацию |
| `studio_list_project_revisions` | список неизменяемых снимков проекта |
| `studio_restore_project_revision` | восстановление ревизии с проверкой текущего SHA-256 |
| `studio_create_scene_from_plan` | AI Director: создание сцены из проверяемого плана |
| `studio_render_scene_svg` | headless SVG-рендер кадра векторной сцены |
| `studio_render_scene_to_mp4` | headless PNG → durable Worker → FFmpeg → MP4 |
| `render_job_download` | скачивание готового MP4 в каталог проекта |
| `studio_write_project` | запись проекта с optimistic concurrency и защитой locked Character DNA |
| `render_queue_list`, `render_job_status`, `render_job_retry`, `render_job_cancel` | управление локальной очередью Worker |
| `render_worker_health` | проверка доступности Worker |
| `studio_ai_director_plan`, `studio_quality_repair_plan` | планирование производства и предложения QC без автоматической мутации |
| `studio_task_create`, `studio_task_status`, `studio_task_start_stage`, `studio_task_complete_stage`, `studio_task_fail_stage`, `studio_task_cancel` | durable orchestration производственной задачи |
| `distributed_render_enqueue`, `distributed_render_status`, `distributed_render_cancel` | управление Supabase distributed render queue |

MCP и редактор используют один и тот же Zod-контракт из `src/core/projectSchema.mjs`: проверяются схема проекта, сцены, слои, объекты, Character DNA, скелеты, веса мешей, pose keyframes и ссылки между сущностями. Каждая структурная операция повторно валидирует весь проект до атомарной записи. Character Lock защищает Character DNA от изменения через специализированный или общий project-write инструмент; разблокировка выполняется отдельной операцией. Lock не блокирует transform/pose keyframes: он сохраняет дизайн персонажа, а не запрещает его анимацию. Перед каждой заменой существующего проекта MCP сохраняет неизменяемую копию в `.rim-history/<project-name>/`. Доступны просмотр версий и восстановление выбранной ревизии; восстановление также сохраняет текущую версию перед заменой. Запись существующего проекта требует `expectedSha256`, полученного из последнего чтения. Это предотвращает незаметное затирание изменений, внесённых другим клиентом. Проекты ограничены 64 MiB, имена ограничены форматом простого имени файла, символические ссылки отклоняются, запись выполняется через временный файл и атомарное переименование.

MCP server — отдельный процесс. Для локального stdio режима его нужно зарегистрировать в MCP host с командой `node` и аргументом `services/mcp-server/server.mjs`. Для удалённого облачного клиента нужен HTTP режим, HTTPS reverse proxy, секретный токен и регистрация удалённого MCP endpoint в настройках клиента. Наличие исходника не означает, что endpoint уже развёрнут или подключён к конкретному аккаунту ChatGPT; это отдельный deployment/onboarding шаг.

### Контейнерное развёртывание MCP + Render Worker

Для удалённого подключения подготовлен отдельный production Dockerfile и Compose stack. Admin-токен в Compose необязателен: сервер можно запускать только с раздельными read/write credentials. MCP и Worker работают в одной внутренней сети Docker; у обоих сервисов отдельные постоянные volumes. HTTP порт MCP опубликован только на loopback хоста, поэтому наружу его следует выводить через reverse proxy с HTTPS и собственными ограничениями доступа.

1. Скопируйте `.env.mcp.example` в `.env`.
2. Сгенерируйте два независимых секрета командой `openssl rand -hex 32` и замените оба placeholder. Не используйте один токен для MCP и Worker.
3. Укажите точные browser origins в `RIM_MCP_ALLOWED_ORIGINS`; wildcard запрещён.
4. Запустите стек:

```bash
docker compose -f compose.mcp.yml --env-file .env up -d --build
```

5. Проверьте локальное здоровье: `curl http://127.0.0.1:8789/healthz`.
6. Настройте HTTPS reverse proxy на `http://127.0.0.1:8789`, сохранив путь `/mcp`. Удалённый MCP URL будет иметь вид `https://<ваш-домен>/mcp`; передавайте MCP bearer token только через защищённую настройку клиента.

Данные проектов хранятся в volume `rim-mcp-projects`, задания и MP4 — в `rim-render-data`. Резервное копирование обоих volumes обязательно. Контейнер не публикует Render Worker напрямую в интернет. Для обновления используйте `docker compose -f compose.mcp.yml --env-file .env up -d --build`; для просмотра журналов — `docker compose -f compose.mcp.yml logs -f mcp-server render-worker`.

Это воспроизводимый deployment package, а не уже работающий публичный сервер: фактический запуск требует вашего хостинга, DNS/HTTPS и секретов. Я не создаю фиктивный адрес и не утверждаю, что ChatGPT уже подключён к нему.

## AI Director и headless renderer

MCP предоставляет инструменты AI Director и headless rendering:

- `studio_create_scene_from_plan` — AI Director передаёт декларативный план новой сцены: длительность, фон, слои, геометрию rect/ellipse/path, z-order и transform keyframes. Сервер проверяет идентификаторы, лимиты размеров/количества объектов, диапазоны координат, палитру и кадры анимации. Создание требует актуальный `expectedSha256`; перед записью создаётся snapshot проекта. Повторное использование уже существующего `sceneId` запрещено, поэтому повторная доставка запроса не создаёт дубликат.
- `studio_render_scene_svg` — headless-рендер конкретного кадра в SVG без браузера и без запуска Vite. Рендерер использует точное положение кадра, интерполяцию transform keyframes и стабильную сортировку слоёв по zIndex. В ответе возвращаются SVG, размеры, номер кадра и число отрисованных объектов.
- `studio_render_scene_to_mp4` — полный headless pipeline: рендер одного PNG за раз, включая процедурные Character DNA rigs и weighted mesh skinning, последовательная отправка в durable Render Worker, FFmpeg encoding, потоковое сохранение MP4 в `.rim-renders/<project>/<scene>.mp4`. В памяти не накапливается вся последовательность кадров.
- `render_job_download` — забирает готовый MP4 из durable Worker после разрыва MCP вызова или таймаута.

Headless PNG/MP4 rasterizer реализован отдельными Node.js модулями `headlessRenderer.mjs` и `headlessCharacterRenderer.mjs`: RGBA software rasterizer + PNG encoder на встроенном `node:zlib`, процедурный skeleton renderer, pose interpolation и linear-blend weighted mesh skinning. Поддерживаются proportion-adjusted rigs, transform keyframes, polygon layer order и interleaved z-order персонажей/слоёв. Он обрабатывает один кадр за раз, ограничивает разрешение 3840×2160, 5 000 primitives и 50 млн raster operations на кадр; MP4 output ограничен 2 GiB и записывается атомарно из временного файла. Worker job сохраняется при ошибке/таймауте, чтобы его можно было проверить, повторить или скачать отдельным MCP инструментом.


## Durable Render Worker

Worker использует каталог `RIM_RENDER_DIR` как постоянное хранилище. В каждой папке задания находятся `job.json`, принятые PNG кадры и MP4 output. Метаданные сохраняются через временный файл и rename.

При первом запросе после запуска процесса Worker сканирует задания:

- сверяет последовательность кадров с фактическими PNG-файлами и IHDR-размерами;
- восстанавливает счётчик принятых кадров и общий размер исходников;
- удаляет временные upload/output файлы, не затрагивая подтверждённые кадры;
- переводит задание, застрявшее в `encoding`, обратно в `uploading`, сохраняя кадры и сообщая, что требуется повторный вызов `complete` или MCP `render_job_retry`;
- сохраняет завершённые результаты, пока не истечёт срок retention или клиент явно не удалит задание.

FFmpeg-процесс не переживает рестарт ОС/контейнера. Поэтому система не заявляет о продолжении прерванного процесса кодирования с середины: она повторно кодирует MP4 из сохранённой последовательности PNG. Это детерминированное восстановление по durable inputs.

Дополнительные endpoints:

- `GET /v1/jobs` — список заданий;
- `POST /v1/jobs/:id/retry` — повтор кодирования при полном наборе кадров;
- существующие create/upload/status/complete/output/delete endpoints сохранены.

Ограничения текущей версии: очередь ограничивает число одновременно активных заданий через `maxActiveJobs`, но пока не является распределённым multi-worker scheduler с гарантией exactly-once между несколькими экземплярами сервера. Для production нескольких реплик потребуется общая транзакционная БД и lease/heartbeat-механизм; локальная файловая очередь рассчитана на один Worker с постоянным диском.

## Pixel-diff браузерного и headless рендереров

Эталонный проект хранится как настоящий файл `fixtures/pixel-diff-v1.rimanim`. Он содержит комбинированную сцену и изолированные rect/ellipse/path сцены с дробными координатами, трансформациями keyframes, прозрачностью, наложением и z-order. `pixel-diff-harness.html` вызывает тот же `drawSceneContent`, который использует production `CanvasStage`; браузерный эталон создаётся Chromium Canvas 2D, а второй PNG — через Node `renderSceneFramePng`.

`npm run test:browser` запускает Vite, Chromium через CDP, рендерит кадры 1/6/12 каждой сцены, декодирует оба PNG и сравнивает RGBA каждого пикселя. В отчёте по каждой сцене/кадру сохраняются max channel error, mean absolute channel error, число и доля отличающихся пикселей и bounding box расхождений. CI прикладывает JSON отчёт отдельным artifact. Пороговые значения настраиваются переменными `RIM_PIXEL_DIFF_MAX_PIXEL_PERCENT` (по умолчанию 10%) и `RIM_PIXEL_DIFF_MAX_MEAN_CHANNEL_ERROR` (по умолчанию 1.0); разница канала до 2 включительно считается шумом квантования.

Pixel-Diff охватывает векторные слои, production compositor, procedural Character DNA и weighted mesh. Дополнительно три кадра (1/60/120) weighted-mesh сцены с анимированной камерой проверяются в нативном разрешении 1920×1080; каждый PNG браузера и Node сравнивается по RGBA. Это не заявление о полной идентичности всех браузерных режимов: onion-skin, draft и selection overlays должны получить собственные эталонные наборы.

## Проверки

```bash
npm run test:worker
npm run test:mcp
npm run test:all
npm run test:browser
npm run build
```

Тесты восстановления моделируют рестарт процесса с сохранённым PNG и статусом `encoding`; проверяют, что кадр остаётся доступным, состояние возвращается в возобновляемое, а повтор кодирования принимается.


## Разграничение прав MCP (least privilege)

HTTP-транспорт поддерживает три независимых типа bearer-токенов:

- `RIM_MCP_READ_TOKEN` — только инструменты чтения: список и сводка проектов, чтение сцен/персонажей/проекта, список ревизий, SVG-рендер кадра, чтение очереди и состояния задач, health-check Worker.
- `RIM_MCP_WRITE_TOKEN` — чтение плюс изменение проекта, создание сцены, восстановление ревизии, запуск MP4-рендера, скачивание результата, повтор и отмена render job.
- `RIM_MCP_TOKEN` — прежний универсальный токен с полным доступом, сохранён для обратной совместимости. Для новых клиентов предпочтительны отдельные read/write credentials.

Все настроенные токены должны содержать не менее 32 символов и быть различными. Генерируйте их независимо (например, `openssl rand -hex 32`). Read-only доступ проверяется на HTTP-границе до вызова MCP-инструмента: неизвестные и не внесённые в allowlist инструменты по умолчанию считаются изменяющими состояние и отклоняются с HTTP 403. Не передавайте write/admin token клиентам, которым достаточно просмотра.

Разграничение относится к Streamable HTTP. Локальный stdio-транспорт наследует доверие от пользователя ОС и запускающего процесса; для недоверенных клиентов используйте HTTP с отдельными токенами. Worker по-прежнему имеет собственный независимый `RIM_RENDER_TOKEN`.


## Единая схема проекта и атомарность MCP-мутаций

Runtime-схема вынесена в `src/core/projectSchema.mjs`. Редакторский TypeScript-модуль и MCP Server импортируют один и тот же Zod-контракт; сервер больше не принимает проект по наличию нескольких полей. Проверяются формат и версия, обязательные поля, временные метки, сцены/слои/объекты, уникальность идентификаторов, keyframes, ссылки на Character DNA, скелетная топология, bone weights, mesh topology и ограничения камеры. Неподдерживаемые будущие версии schema отклоняются, а не трактуются как schema v1.

MCP-мутации `studio_write_project`, `studio_create_scene_from_plan` и `studio_restore_project_revision` сериализуются по имени проекта внутри процесса. Проверка ожидаемого SHA выполняется уже внутри очереди: из десяти одновременных записей с одним исходным SHA только первая может завершиться; остальные получают stale-SHA ошибку и не перезаписывают победившее изменение. Snapshot создаётся только для реально принятой записи.

**Эксплуатационное ограничение:** блокировка действует внутри одного MCP-процесса. Не запускайте несколько MCP-процессов с общим `RIM_PROJECT_DIR`. Для нескольких реплик на общем хранилище потребуется межпроцессный lock/транзакционная БД с lease и fencing token.
