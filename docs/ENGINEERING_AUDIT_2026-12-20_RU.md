# RIM Studio — инженерный аудит на 2026-12-20

## Итог

RIM Studio находится в отдельном репозитории `dikijkot965-cpu/Rim-Animation-Studio`. Основной рабочий код — ветка `main`. На момент фиксации аудита HEAD: `c67719216eda0f345872f44cd1a81b295df0a0cd`.

Запрошенный Grok video workflow в MCP в основном реализован и развернут. Критический остаточный блокер — не MCP и не audio clip API, а отсутствие активного FFmpeg worker в Production: GitHub Actions пропускает обработку из-за отсутствующих repository secrets.

## Production

| Компонент | Состояние | Проверка |
|---|---|---|
| Supabase `studio-mcp` | ACTIVE, v44 | После deploy прочитана функция; 18 файлов; audioTools/oauth совпадают с main |
| Remote MCP registry | 92 tools | MCP verification run #506 завершился success |
| Lip-sync tools | 3 инструмента | Присутствуют в deployed audioTools и в main |
| Supabase `studio-render` | ACTIVE, v6 | Существующая версия сохранена |
| Cloudflare OAuth gateway `rim-studio-mcp-oauth` | version 9, 100% deployed | Deployed Worker source byte-for-byte совпадает с `services/mcp-server/oauth-gateway-worker.mjs`; health probe проверяет реальный upstream |
| FFmpeg worker | НЕ активен | Последний наблюдаемый workflow run #35 пропустил checkout, npm, FFmpeg и запуск worker |

### Почему worker не работает

Workflow `.github/workflows/studio-render-worker.yml` запускается по расписанию каждые пять минут, но до установки Node/FFmpeg проверяет два repository Actions secrets:

- `RIM_STUDIO_SUPABASE_URL`
- `RIM_STUDIO_SUPABASE_SERVICE_ROLE_KEY`

В последнем наблюдаемом запуске оба значения отсутствовали. Workflow завершился с зелёным статусом после `skip=true`, но ни одного render job не обработал. До добавления этих secrets или запуска постоянного Docker Compose worker jobs остаются в очереди.

## Реализовано или восстановлено в этой сессии

1. Синхронизирован удалённый MCP с уже работающей Production-реализацией lip-sync, которая ранее отсутствовала в GitHub main:
   - `studio_audio_read_lipsync`
   - `studio_audio_set_lipsync`
   - `studio_audio_align_lipsync_from_transcript`
2. Перенесены viseme keyframes в общую project schema и TypeScript-модель `SceneCharacter`.
3. Перенесена отрисовка viseme в headless Character renderer и frame renderer; PNG readback теперь отражает mouth keyframes.
4. Добавлен интеграционный тест: создать starter project → оценить lip-sync по WAV/transcript → прочитать keyframes → вручную записать viseme → получить кадр → подтвердить изменение PNG SHA-256 → очистить ключи.
5. Сохранена поддержка внешнего Voice-коннектора: при импорте WAV без Piper `voiceId` ассет маркируется `external`, а не ошибочно как Ruslan. Добавлен regression test с отдельным content hash, чтобы не маскировать проверку deduplication.
6. OAuth consent labels обновлены: `studio:read` явно включает аудиотаймлайн, `studio:write` — аудиоассеты и микшер, `studio:render` — MP4 с аудиомикшированием.
7. Исправлен тест Node audio DSP: Float32 samples сравниваются с допуском (10^{-6}), соответствующим точности хранения, вместо неверного exact decimal equality.
8. Обновлены README, CHANGELOG, Grok runbook и MCP contract docs.

## Проверенные тесты

- **MCP verification #509 — success** на commit `c67719216eda0f345872f44cd1a81b295df0a0cd`: Edge Function typecheck, syntax/database contracts, remote MCP core/OAuth, local MCP, Cloudflare gateway and deployment contracts.
- Typecheck MCP и render Edge Functions — success в том же MCP verification run.
- MCP syntax/database contract checks — success.
- Тест transcript-guided lip-sync и реального server frame readback — success.
- Audio voiceover/mixer optimistic-concurrency workflow — success.
- OAuth 2.1 / PKCE tests — success.
- Полный build/package + browser Pixel-Diff + container FFmpeg pipeline: run #1574 был queued/pending на момент подготовки аудита; зелёный результат здесь не заявляется.

## Файлы runtime

- `supabase/functions/studio-mcp/core.mjs`
- `supabase/functions/studio-mcp/audioTools.mjs`
- `supabase/functions/studio-mcp/oauth.mjs`
- `src/core/projectSchema.mjs` и идентичная remote-копия
- `src/core/types.ts`
- `services/mcp-server/headlessCharacterRenderer.mjs`
- `services/mcp-server/headlessRenderer.mjs`
- Идентичные deploy-bundle копии в `supabase/functions/studio-mcp/_shared/`
- Regression tests в `scripts/test-studio-mcp-core.mjs`, `scripts/test-studio-mcp-oauth.mjs`, `scripts/test-mcp-oauth-contract.mjs`, `scripts/test-audio-dsp-node.mjs`

Production deployment обновлён до v44 с сохранением всех 18 файлов функции; deploy не заменял функцию сокращённым набором файлов. Cloudflare OAuth gateway развернут как version 9 (100% traffic), а его deployed script проверен на точное совпадение с `main`.

## Текущие ограничения

- Удалённая генерация речи внутри MCP отсутствует. WAV создаётся локальным Piper или внешним Voice-коннектором.
- Автоматический lip-sync — energy-assisted estimate по русской транскрипции, не ASR/phoneme recognition/forced alignment.
- Browser Canvas preview пока не использует viseme keyframes; для проверки используйте MCP `studio_get_frames` и серверный рендер.
- Серверный микшер учитывает gain, pan, mute/solo, automation и fades; EQ/compressor/delay/reverb rack не воспроизводится Node worker полностью.
- Один asset ограничен 2 MiB, суммарный бюджет assets проекта — 9 MiB. Server audio mix ограничен пятью минутами и 64 MiB WAV.
- Реальный Grok OAuth session и пользовательский signed MP4 со звуком не проверены, поскольку worker не запущен.

## Следующий обязательный шаг

Добавить два Actions secrets в GitHub repository settings (не передавать service-role key в чат), либо запустить persistent Docker Compose worker. После этого провести один end-to-end сценарий: Grok OAuth → starter project → rig/timeline → voice WAV → audio clip → viseme keyframes → frame readback → enqueue → worker success → `audioIncluded: true` → `download.url` → фактическая проверка MP4 со звуком.


## Session addendum — 2026-12-20, commit `0640ca4`

- Fixed the documented browser-preview gap: `CanvasStage` now selects the most recent `mouthKeyframes` entry at or before the playhead and passes its viseme to the Canvas character renderer. Procedural characters render all supported mouth shapes; mesh-backed characters overlay non-rest visemes at the evaluated head transform, matching the Node renderer's selection rule.
- Extended `fixtures/pixel-diff-character-mesh.rimanim` with nine viseme keys covering all eight supported shapes and wired the browser harness to use them. Added focused `test:core` assertions for open/rest plus teeth/tongue drawing.
- Commit `0640ca47d7082f528f0a3d6c3a67d4c5532ca0e7` is on `main`. MCP verification run #510 passed Edge Function typechecks, syntax/database contracts, remote MCP/OAuth tests, and local MCP/Cloudflare/deployment contracts. The production MCP deploy step was skipped because deployment credentials were unavailable.
- Full build/test run #1576 is pending. The older run #1567 remains in `npm run test:all` since 2026-12-20 05:29 UTC; it has not advanced beyond that step, so no full-suite or Pixel-Diff pass is claimed for commit `0640ca4`.
