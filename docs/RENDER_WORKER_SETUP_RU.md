# FFmpeg Render Worker — настройка

## Что делает интеграция

RIM Animation Studio может отправлять PNG-кадры сцены в отдельный Render Worker и получать готовый MP4/H.264. В браузере кадры рендерятся последовательно: следующий кадр не начинается, пока текущий Blob не принят worker'ом. Вся последовательность не хранится в памяти браузера.

Клиентский API: `renderSceneToMp4(project, sceneId, config, onProgress, signal)` в `src/animation/videoExport.ts`.

## Переменные worker

- `RIM_RENDER_TOKEN` — обязательный секретный Bearer token, минимум 32 символа при запуске standalone server.
- `RIM_RENDER_ALLOWED_ORIGINS` — точный список разрешённых browser origins через запятую, например `https://studio.example,https://preview.example`.
- `RIM_RENDER_DIR` — каталог заданий.
- `FFMPEG_PATH` — путь к FFmpeg, если бинарник не находится в PATH.
- `PORT` — порт HTTP-сервера, по умолчанию 8788.

Пример запуска:

```sh
RIM_RENDER_TOKEN='replace-with-a-long-random-secret' \
RIM_RENDER_ALLOWED_ORIGINS='https://your-studio-host.example' \
RIM_RENDER_DIR='/var/lib/rim-render-jobs' \
PORT=8788 node services/render-worker/server.mjs
```

Worker должен работать за HTTPS reverse proxy. Не открывайте его без токена и не используйте wildcard CORS. Origin — это схема + домен + порт, без пути. Для GitHub Pages указывается домен сайта, а не путь репозитория.

## Экспорт из интерфейса

Старый standalone HTTP worker (`server.mjs`) остаётся совместимым API для самостоятельных инсталляций. Однако актуальный account/cloud workflow не должен просить пользователя вручную вводить URL worker, service-role key или постоянный серверный токен. Для аккаунтного MP4 используйте панель **«Аккаунт · AI» → «Производство»**: она работает через авторизованный облачный transport и очередь заданий. Не помещайте серверные секреты в браузер, `.rimanim`, IndexedDB или URL.

## Ограничения

- Видеокадры создаются браузерным Canvas 2D, затем передаются worker'у.
- Worker принимает последовательные PNG, проверяет PNG IHDR и размеры, затем запускает FFmpeg.
- Первая версия экспортирует видео без звука (`-an`).
- Лимиты worker по умолчанию: до 3840×2160, 60 FPS, 10 800 кадров, 12 MiB на кадр и 2 GiB на задание.
- Worker удаляет job после успешного скачивания результата; при аварии неуспешное задание остаётся доступным для диагностики до истечения срока хранения.
- Для длинных проектов требуется достаточно места на диске и ресурсов CPU. Фиксированное время рендеринга не гарантируется.

## Проверки

`npm run test:worker` проверяет API, порядок кадров, ограничения и CORS allowlist.

`npm run test:render` проверяет полный маршрут: Canvas PNG → авторизованный worker → FFmpeg → MP4 download → удаление завершённого задания.


## Distributed queue worker (account-bound MP4)

Для очереди Supabase используется отдельный процесс:

Политика `rim_render_artifacts_delete_own` разрешает `DELETE` в bucket `rim-render-artifacts` только для объектов, первый сегмент пути которых равен `auth.uid()`. Браузер не получает service-role key. Если подготовка кадров прерывается до отправки задания в очередь, Studio удаляет ожидаемую последовательность PNG через пользовательскую Storage-сессию. После попытки enqueue браузер не удаляет кадры автоматически: из-за потери сетевого ответа задание могло уже сохраниться, а повторная отправка использует тот же idempotency key.

```sh
SUPABASE_URL='https://<project>.supabase.co' \
SUPABASE_SERVICE_ROLE_KEY='<server-only-secret>' \
RIM_RENDER_ARTIFACT_BUCKET='rim-render-artifacts' \
RIM_DISTRIBUTED_WORKER_ID='rim-worker-01' \
RIM_DISTRIBUTED_CONCURRENCY='1' \
RIM_RENDER_LEASE_SECONDS='90' \
node services/render-worker/distributedRenderer.mjs
```

Процесс забирает задания через service-role-only RPC, проверяет owner/project/scene namespace, загружает PNG из приватного bucket, проверяет IHDR/размеры, кодирует MP4 через FFmpeg, считает SHA-256 и сохраняет артефакт в приватное хранилище. Исходные PNG удаляются пакетами только после подтверждённого lease-fenced перехода задания в терминальное состояние (`succeeded`, `failed` без оставшихся попыток или `cancelled`); при retry кадры сохраняются. В БД фиксируется `source_frames_cleaned_at`. При старте worker дополнительно выбирает до 50 терминальных заданий без отметки очистки и повторяет удаление — это восстанавливает ситуацию, когда процесс завершился после изменения статуса, но до удаления PNG или записи маркера. Если очистка временно не удалась, MP4/статус задания не откатываются, а кадры остаются приватными и попадут в повторную обработку. Внешний ingress не нужен; обязательны исходящие HTTPS-запросы к Supabase. Health endpoint по умолчанию доступен на `8789/healthz` и предназначен для внутреннего мониторинга. При отмене во время FFmpeg worker сначала отправляет дочернему процессу `SIGTERM`; если он не завершился за grace period (по умолчанию 10 секунд), отправляется `SIGKILL`. Это не позволяет зависшему FFmpeg удерживать lease бесконечно.

**Бесплатный автоматический режим:** workflow `.github/workflows/studio-render-worker.yml` запускается по расписанию каждые 15 минут и дополнительно доступен через ручной запуск GitHub Actions. Репозиторий публичный, поэтому стандартный GitHub-hosted runner для этого workflow не требует покупки отдельного хостинга или платного runner. Для включения обработки необходимо один раз добавить в Settings → Secrets and variables → Actions два repository secrets: `RIM_STUDIO_SUPABASE_URL` и `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`. Секреты используются только на стороне runner; service-role key не попадает в браузер и исходники. При пустой очереди worker завершает работу после 90 секунд простоя; один запуск ограничен 55 минутами, а GitHub job — 60 минутами. Повторный плановый запуск подхватывает оставшиеся задания. Если секреты ещё не добавлены, плановый запуск корректно пропускает обработку, а ручной запуск завершится диагностической ошибкой. Расписание GitHub Actions не является real-time SLA: запуск может задерживаться, поэтому это бесплатная пакетная обработка, а не постоянно работающий сервер.

Никогда не добавляйте service-role key в исходники, GitHub variables, клиентские настройки или публичные логи; используйте только секреты GitHub Actions либо secret manager выбранного хостинга.
