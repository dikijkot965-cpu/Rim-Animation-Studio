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

1. Откройте панель **MP4 · FFmpeg**.
2. Укажите URL worker, например `https://render.example.com`.
3. Введите Bearer token.
4. Нажмите **Рендерить MP4**.

Токен хранится только в оперативном состоянии интерфейса и очищается после экспорта/закрытия панели; он не включается в `.rimanim`, IndexedDB или URL. Пользователь вводит его заново после перезагрузки страницы.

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
