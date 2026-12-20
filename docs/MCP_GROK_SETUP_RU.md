# RIM Studio MCP — подключение Grok через OAuth

## Один адрес сервера

**MCP Server URL**

https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp

Это единственный адрес, который нужно указать в Grok. Не добавляйте apikey, Bearer token, service-role key или другие HTTP-заголовки.

## Подключение за один вход

1. Откройте https://grok.com/connectors.
2. Выберите **New Connector → Custom**.
3. Вставьте URL RIM Studio MCP выше.
4. Сохраните подключение. Grok автоматически обнаружит OAuth 2.1 metadata и зарегистрирует публичный OAuth-клиент через Dynamic Client Registration.
5. Откроется страница **«Вход через RIM»**. Нажмите **«Продолжить через RIM Auth»**.
6. В приложении RIM войдите существующим способом, доступным вашему аккаунту (основной вариант — Telegram OIDC; также поддерживается заранее настроенный вход по секретной фразе).
7. После входа RIM покажет отдельное окно согласия. Выберите права и подтвердите подключение.
8. RIM передаст MCP-серверу подтверждение через защищённый HTTPS POST с текущей сессией в заголовке Authorization. Сессионный токен не помещается в URL и не передаётся Grok.
9. RIM вернёт браузер в Grok. После обмена одноразового authorization code подключение будет готово; access token обновляется через refresh token автоматически.

Ручной выпуск и копирование персонального MCP-ключа больше не требуются. Авторизация выполняется внутри самого RIM. MCP не создаёт отдельную учётную запись и не запрашивает пароль от RIM.

## Что именно разрешается

RIM запрашивает три отдельные области доступа. На странице согласия они показываются до выдачи токена.

| Scope | Доступ |
|---|---|
| studio:read | Список и чтение проектов, сцен, Character DNA/ригов, таймлайнов, PNG-кадров и аудиодорожек/ассетов; проверка готовности экспорта и статуса MP4 |
| studio:write | Создание и изменение проектов, персонажей, поз, слоёв, raster/vector cels, keyframes, audio assets, clips и mixer tracks |
| studio:render | Запуск и отмена серверного MP4-рендера, включая микширование аудио и AAC muxing |

На странице согласия можно отдельно снять или оставить каждое разрешение; в OAuth-токен попадут только выбранные права, которые Grok запросил. Если клиент не передал scope, по умолчанию выдаётся только `studio:read`. Сервер проверяет scope на каждом вызове инструмента и скрывает недоступные инструменты из `tools/list`. Активные подключения можно посмотреть и отозвать в RIM Studio → Cloud Sync → «Подключённые AI-приложения».

Удалённый MCP также поддерживает AI Director, предложения QC-исправлений, Motion Library и облачные производственные задачи: создание задачи, чтение состояния, последовательный запуск этапов, фиксацию результата/ошибки и отмену. Состояние задач хранится в закрытой таблице Supabase и защищено проверкой владельца и номера ревизии.

## Визуальное получение кадров

- `studio_get_frame` возвращает один настоящий PNG-кадр как MCP image content block и отдельный JSON-блок с номером кадра, размерами, числом объектов и SHA-256.
- `studio_get_frames` принимает `fromFrame`, `toFrame` и необязательный `step`; возвращает до 8 PNG-кадров в одном вызове, каждый отдельным image content block.

## Пакетное рисование и анимация

Для сложной композиции Grok не должен создавать каждый объект отдельным запросом:

- `studio_batch_create_drawing_objects` создаёт до 128 прямоугольников, эллипсов, векторных путей или PNG-объектов в одном слое за одну ревизию.
- `studio_batch_update_drawing_objects` обновляет геометрию, заливку, обводку, прозрачность и экспозицию до 128 разных объектов за одну ревизию.
- `studio_batch_upsert_object_keyframes` записывает до 256 transform-ключей одного объекта за одну ревизию.
- `studio_batch_upsert_camera_keyframes` записывает до 256 ключей камеры за одну ревизию.

Все batch-операции требуют актуальный `expectedSha256`, соблюдают блокировку слоёв, пределы проекта и проверку схемы. Ошибка в одном элементе отклоняет весь batch; существующие ключи не заменяются без `replaceExisting: true`. Новые операции записи требуют `studio:write`.
- Для диапазона действует общий предел 3,5 MiB PNG-данных. Если предел превышен, разбей диапазон на несколько вызовов или увеличь `step`.
- Полный RGBA readback по умолчанию не передаётся: он значительно больше PNG. Для небольших кадров его можно явно запросить через `includeRgba: true`; размер RGBA ограничен 1 MiB, а суммарный бинарный payload — 3,5 MiB. Старый `studio_render_frame_readback` сохранён как совместимый alias.
- Оба новых инструмента доступны только с разрешением `studio:read`; они не изменяют проект и не создают новую ревизию.

## Техническая схема авторизации

- OAuth 2.1 Authorization Code Flow.
- PKCE обязателен; поддерживается только S256.
- Dynamic Client Registration для Grok.
- Одноразовые authorization codes действуют 5 минут и привязаны к client ID, redirect URI и PKCE challenge.
- Access token действует 1 час; refresh token — до 30 дней с ротацией при обновлении.
- В БД сохраняются только SHA-256-хеши кодов и токенов.
- OAuth-клиент не получает Supabase service-role key.
- Все проекты и рендер-задания изолируются по ID пользователя, полученному из подтверждённой авторизации.
- Старые персональные ключи rim_mcp_ временно поддерживаются для совместимости, но для нового подключения их создавать не нужно.

## OAuth discovery endpoints

Эти адреса используются самим Grok автоматически; вручную вводить их не нужно.

- Protected Resource Metadata: https://rim-studio-mcp-oauth.dikijkot965.workers.dev/.well-known/oauth-protected-resource/mcp
- Authorization Server Metadata: https://rim-studio-mcp-oauth.dikijkot965.workers.dev/.well-known/oauth-authorization-server/mcp
- Authorization: https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/authorize
- Token: https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/token
- Dynamic Client Registration: https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/register

## Создание первого видео через Grok

После подключения отправьте Grok:

> Создай в RIM Animation Studio законченный короткий мультфильм длительностью 5 секунд, 1920×1080, 24 FPS. Работай через инструменты RIM Studio MCP, а не просто описывай будущую работу. Сначала проверь мои облачные проекты; если grok-first-video.rimanim отсутствует, создай его. Сделай одну сцену на 120 кадров с понятным началом, развитием действия и финалом. Создай выразительный фон и несколько векторных объектов на отдельных слоях. Добавь персонажей, если в доступном Character DNA есть подходящие; не выдумывай несуществующие ID. Сделай несколько согласованных движений с ключевыми кадрами и плавным easing. После каждого изменения используй последнюю SHA-256 ревизию, не перезаписывай более новую версию. В конце вызови studio_validate_video_export, устрани блокирующие ошибки, затем studio_enqueue_scene_render с последним expectedSha256 и уникальным idempotencyKey. Запомни jobId, опрашивай studio_get_render_job до конечного статуса. При succeeded верни реальную download.url; не говори, что видео готово, пока сервер не подтвердил успешный MP4.

## Серверный MP4-рендер

Grok записывает проект как .rimanim в облачное хранилище RIM. studio_enqueue_scene_render фиксирует неизменяемый snapshot и ставит задание в Supabase очередь. Доверенный Node.js worker:
1. проверяет SHA-256 и схему snapshot;
2. растеризует кадры headless renderer RIM Studio;
3. кодирует MP4/H.264 через FFmpeg;
4. загружает результат в приватный bucket;
5. возвращает Grok временную signed URL через studio_get_render_job.

Для этого процесса должен работать distributed render worker. Если задание долго остаётся queued, проверьте GitHub Actions workflow **RIM Studio Distributed Render Worker** или постоянный Docker worker. Worker требует серверные repository secrets RIM_STUDIO_SUPABASE_URL и RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY; эти значения нельзя вставлять в Grok, браузер или чат.

## Если подключение не запускает вход

1. Убедитесь, что в Grok вставлен именно URL MCP Server из первого раздела, без суффиксов и заголовков.
2. Удалите старую конфигурацию RIM с ручным Bearer token, если она была создана ранее.
3. Создайте Custom connector заново, чтобы Grok перечитал OAuth metadata.
4. Если сервер отвечает 401, проверьте, что Grok получил WWW-Authenticate с адресом protected-resource metadata.
5. Если браузер показывает ошибку согласия, проверьте, что RIM открылся по адресу https://dikijkot965-cpu.github.io/Rim/ и что браузер сохранил sessionStorage при переходе в Telegram и возврате в RIM. Callback URI должен быть зарегистрирован Grok через DCR.

## Важно: источник RIM Auth

OAuth consent bridge находится в основном приложении RIM и передаёт JWT сессии проекта RIM Messenger (xxvcsaomkyknudoaixbs). У RIM Studio отдельный Supabase data project (rmfjdzlybnuxywnqhcaj), поэтому Studio MCP проверяет этот JWT через публичный Auth endpoint проекта RIM Messenger, а не через Auth endpoint проекта Studio. Владелец OAuth-подключения — UUID пользователя, подтверждённый RIM Auth. Service-role credentials и JWT не передаются Grok.

## Озвучка и аудиомикшер через MCP

Remote MCP теперь управляет аудиосценой отдельным набором инструментов:
- `studio_audio_read_lipsync` — чтение viseme keyframes персонажа.
- `studio_audio_set_lipsync` — запись/очистка кадров рта (`rest`, `closed`, `open`, `wide`, `round`, `teeth`, `fv`, `tongue`).
- `studio_audio_align_lipsync_from_transcript` — оценочная привязка русской транскрипции к WAV по энергетическим речевым сегментам.
- `studio_audio_voiceover_status` — доступные русские профили Piper и граница локального синтеза.
- `studio_audio_read_timeline` — чтение дорожек, клипов, WAV-ассетов, панорамы, громкости, fade и automation.
- `studio_audio_create_track`, `studio_audio_update_track`, `studio_audio_delete_track`.
- `studio_audio_create_clip`, `studio_audio_update_clip`, `studio_audio_delete_clip`.
- `studio_audio_batch_update_clips` — атомарное пакетное редактирование до 128 клипов.
- `studio_audio_attach_voiceover` — регистрация готового WAV и создание клипа одной транзакцией. Для Piper передай соответствующий `voiceId` (`ru_RU-ruslan-medium`, `ru_RU-irina-medium`, `ru_RU-dmitri-medium` или `ru_RU-denis-medium`); для внешнего Voice-коннектора `voiceId` опусти — ассет будет помечен как `external`, а не ошибочно записан как голос Руслан.

Piper генерирует речь локально в открытой вкладке RIM Studio. MCP не может напрямую запустить ONNX-сессию внутри браузера, поэтому `studio_audio_attach_voiceover` принимает уже созданный WAV. Внешний Voice-коннектор также может подготовить WAV для импорта. После импорта Grok может читать, двигать, обрезать, маршрутизировать и пакетно редактировать аудиоклипы.

### Рекомендуемый audio pipeline для Grok

1. Вызови `studio_audio_voiceover_status`, чтобы проверить реальные возможности синтеза, и `studio_audio_read_timeline`, чтобы не создавать дублирующие дорожки или клипы.
2. Получи речь через Piper в открытой вкладке Studio либо через подключённый внешний Voice-коннектор. Для MCP подготовь **PCM16 WAV**, mono или stereo, 8–96 kHz. MP3 напрямую в audio clip не передаётся: сначала преобразуй его в WAV.
3. Проверь ограничения до передачи: один встроенный asset — максимум **2 MiB**, суммарный бюджет assets проекта — **9 MiB**, в одной сцене — до **128 audio clips** и до **16 mixer tracks**. Если WAV превышает лимит, экспортируй речь отдельными короткими фразами/сегментами; не обрезай бинарные данные простым усечением.
4. Вызови `studio_audio_attach_voiceover` с `name`, `sceneId`, актуальным `expectedSha256`, `assetName`, `text`, `wavBase64`, `startFrame`; при наличии метаданных передай `voiceId`, а при необходимости — `durationFrames`, `trackId` и `gain`. Инструмент атомарно регистрирует WAV asset и создаёт клип.
5. Сохрани возвращённый новый `sha256`. Затем повторно вызови `studio_audio_read_timeline`, получи созданный `clipId` и проверь `startFrame`, `durationFrames`, источник и дорожку.
6. Для правок используй `studio_audio_update_clip` или `studio_audio_batch_update_clips`; поля клипа включают `startFrame`, `durationFrames`, `sourceStartFrame`, `gain`, `pan`, `muted`, `fadeInFrames`, `fadeOutFrames`, `trackId`. После каждой записи используй последний SHA-256.
7. Перед экспортом вызови `studio_validate_video_export`. Убедись, что preflight видит активные audio clips и ожидаемую длительность аудиомикса. Затем запускай рендер только с последним `expectedSha256`.

Липсинк требует Character DNA с костью `head`. Автоматическая функция — только transcript-guided energy-assisted estimate: она не выполняет ASR, не распознаёт фонемы и не делает forced alignment. После неё прочитай viseme keyframes, проверь несколько кадров через `studio_get_frames` и при необходимости поправь их `studio_audio_set_lipsync`.

Не утверждай, что речь синтезирована внутри удалённого MCP: удалённая Piper-инференция не реализована. Не утверждай, что MP4 содержит звук, пока `studio_get_render_job` не вернул `succeeded` и `audioIncluded: true`.

### Звук в серверном MP4

При вызове `studio_enqueue_scene_render` worker берёт аудиоклипы из того же неизменяемого `.rimanim` snapshot, сводит их в PCM16 Stereo WAV и передаёт FFmpeg для AAC muxing. Учитываются mute/solo, gain, pan, автоматизация громкости/панорамы и fades. Ограничение серверного микса — 5 минут и 64 MiB WAV. Если в сцене нет активных аудиоклипов, создаётся видео без звуковой дорожки.

## Получение готового MP4

1. Вызови `studio_enqueue_scene_render` с последним `expectedSha256`, `sceneId`, профилем и уникальным `idempotencyKey`.
2. Сохрани `job.id`; опрашивай `studio_get_render_job` с разумным интервалом, пока `job.status` не станет терминальным. Не создавай повторную job на каждый poll.
3. Для видео со звуком требуй одновременно `job.status === "succeeded"` и `job.result.audioIncluded === true`. Дополнительно проверь `job.result.audioCodec === "aac"` и `job.result.audioDurationSeconds`.
4. Забирай MP4 из `download.url` в ответе `studio_get_render_job`. Это account-scoped signed URL, действующий **3600 секунд**; не сохраняй его как постоянную ссылку и не публикуй в открытом доступе.
5. Если статус остаётся `queued`, не объявляй рендер зависшим и не создавай дубликаты: сначала проверь наличие worker. Без worker очередь не обрабатывается.

### Обязательная конфигурация render worker

GitHub Actions запускает ephemeral FFmpeg worker по расписанию каждые 5 минут и после релевантных push. Он реально стартует только при наличии двух repository Actions secrets:

- `RIM_STUDIO_SUPABASE_URL`
- `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`

Если они не заданы, шаг проверки credentials завершается с `skip=true`, остальные шаги пропускаются, а workflow может иметь зелёный статус при **нулевой обработке jobs**. Альтернатива — постоянно работающий Docker Compose worker из `deploy/distributed-render-worker.compose.yml` с теми же серверными переменными. Никогда не передавай service-role key Grok или браузеру.
