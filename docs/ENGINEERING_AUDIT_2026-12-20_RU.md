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


## Session addendum — repository verification, 2026-12-20 09:44 UTC

### Authoritative source state

- Current main HEAD observed through GitHub: 1f6928f756a9ca137aee0f99f0053e7c2ee72b94 (fix(docker): include runtime dependency graph in MCP and render images).
- The earlier audit snapshot at c677192... is historical and must not be treated as the current HEAD.
- Rim-Animation-Studio is a separate public repository. Its recursive main tree contains 244 entries, including the editor, shared animation evaluator, browser and Node renderers, MCP server, Supabase Edge Functions, render workers, fixtures and test suites.
- The main Rim repository has no embedded copy of the Studio editor/runtime in its main tree. Its Studio-related integration is limited to RIM-side MCP connection/auth bridge code and documentation. PR #89 (merged 2026-12-11) introduced `src/application/rim-mcp-oauth-bridge.js` and its tests; this confirms an authentication/connection boundary, not a shared editor runtime. Do not copy or merge the Studio application into the messenger repository without a separate architecture decision.
- Branch inventory observed: 80 branches in Rim-Animation-Studio; 105 branches in Rim (100 on page 1 and 5 on page 2). The Studio branch list includes historical renderer, animation, mesh, Pixel-Diff and MCP engineering branches.
- Studio PR inventory: 80 total historical/open/closed PRs; three currently open at the time checked: #79 (MCP OAuth external identity), #77 (animation evaluation parity), #76 (engineering audit documentation). RIM PR inventory: 98 total, including open PRs #98, #97 and #93 at the time checked.
- Studio GitHub Releases list is empty; the Git refs/tags endpoint returned 404, so no Studio tag refs were found. The main RIM repository has 37 tag refs in the returned collection.

### Current CI evidence

- Build/package workflow run 50609199826 (current HEAD): SUCCESS. Its completed job reports success for locked dependency installation, Chromium installation, the combined core/worker/MCP/browser Pixel-Diff test step, production MCP endpoint smoke test, Pixel-Diff artifact upload, TypeScript/Vite build, production image validation, containerized MCP endpoint and real FFmpeg render, MP4 artifact upload, and GitHub Pages deployment. https://github.com/dikijkot965-cpu/Rim-Animation-Studio/actions/runs/50609199826
- MCP verification run 50609199750 (same HEAD): SUCCESS for Edge Function typechecks, syntax/database contracts, remote MCP/OAuth tests, and local MCP/Cloudflare/deployment contracts. The production Edge Function deploy step was SKIPPED because deployment credentials were unavailable. Workflow success must not be misreported as a production redeploy. https://github.com/dikijkot965-cpu/Rim-Animation-Studio/actions/runs/50609199750
- Scheduled distributed-worker run 50624058224: workflow conclusion SUCCESS, but checkout, dependency installation, FFmpeg installation, queue-contract verification and worker startup were skipped after its credential gate. This is not a processed render and does not resolve the production worker blocker. https://github.com/dikijkot965-cpu/Rim-Animation-Studio/actions/runs/50624058224
- The successful build workflow's containerized FFmpeg render proves the checked-in worker/image path can complete its CI fixture. It does not prove that the separately scheduled production worker is active or that a user's queued production job is being processed.

### Open PR divergence — do not merge blindly

- PR #77 proposes strict deterministic animation/keyframe validation and browser/Node evaluator parity. Its head is 52 commits ahead and 782 commits behind the current main comparison point. It is an old divergent line, not a clean fast-forward candidate. Its concepts should be checked against current main before any selective port; do not merge the branch wholesale.
- PR #79 proposes cross-project RIM Auth identity support for MCP OAuth. Its head is 9 commits ahead and 721 commits behind current main. It is also divergent and must be reviewed as a selective patch against current OAuth code, not merged wholesale.
- PR #76 is an open audit-documentation PR. Compare its claims with current workflow evidence before accepting any status text.

### Updated technical assessment

- The earlier statement that the full build/Pixel-Diff/container FFmpeg pipeline was pending is superseded: the current main HEAD has a successful build/package workflow with the complete combined test step and container FFmpeg render.
- The earlier browser Canvas viseme-preview gap is superseded by the mainline implementation and regression fixture described above.
- The production distributed worker remains blocked by missing repository Actions credentials, despite the successful local/containerized CI render.
- Current Pixel-Diff contract reports 46 browser/Node frame comparisons across vector/alpha, procedural character, native 1920×1080 character/mesh, animated mesh/camera and native raster-cel fixtures. The successful CI step is evidence that the suite passed on this HEAD; this addendum does not invent new per-frame measurements or claim zero pixel divergence.
- The latest main commit sequence also includes fixes for Node/browser pose blending, viseme placement and face alignment, strict TypeScript nullability, voice text normalization/phonemizer segment bounds, and Docker runtime dependency inclusion. These changes are present in main; this audit addendum does not claim independent local execution outside GitHub Actions.

### Session scope and limits

This session performed a read-only audit of repository metadata, branch/PR inventories, main tree structure, documentation, recent commits and GitHub Actions job outcomes, then updated this audit record. No application source code was changed, no PR was merged, no branch was force-updated, and no production secret or deployment configuration was changed. The connector did not provide a local checkout/runtime in which to independently run npm commands or inspect uncommitted/local branches.
\n\n## Session addendum — 2026-12-20 13:13 UTC, main HEAD `6a28abf328744fa225d97a70df460acb79ffe8b5`\n\n- Re-queried the exact current `main` HEAD and its push workflow. Build/package run `50629625375` completed successfully; its `build-package` job passed dependency install, Deno Edge Function typecheck, the combined core/worker/MCP/browser Pixel-Diff suite, public MCP smoke test, TypeScript/Vite build, production image validation, containerized MCP and real FFmpeg fixture render, artifact uploads and Pages deployment.\n- Downloaded and inspected the workflow's `rim-pixel-diff-report.json` artifact rather than relying on documentation. It records **46** browser/Node frame comparisons. The earlier 35-frame count omitted the 11 layered-animation frames.\n- Measured worst category values: vector/alpha 5.2552% tolerant differing pixels / 0.4283 MAE / 76 max channel; procedural character 5.3481% / 0.9728 / 179; weighted mesh 3.9371% / 0.4716 / 146; native 1920×1080 mesh 1.3221% / 0.1916 / 137; layered animation 3.7448% / 0.4488 / 116; raster cel 0% tolerant visible mismatches / 0.0098 MAE / 1 max channel.\n- Confirmed the harness enforces regression assertions for vector, character, weighted mesh, high-resolution mesh, layered animation and raster cels. The prior documentation statement that mesh metrics were characterization-only was stale. The weighted-mesh ceiling remains 4.0%; the observed 3.9371% leaves little headroom and must not be hidden by widening the threshold.\n- The current `main` includes the consolidated external RIM Auth identity migration `20261217190000_external_rim_auth_identity.sql` and regression coverage for all five owner foreign keys. Open PR #79 is a divergent duplicate line (9 commits ahead, 726 behind) and should not be merged wholesale. Open PR #77 is similarly divergent (52 ahead, 787 behind); its deterministic animation invariants are already present in current mainline code/tests. PR #76 is documentation-only and also diverged.\n- This addendum is a verified documentation reconciliation. No application source, schema or production deployment was changed in this addendum. The successful build workflow does not remove the separately documented production worker credential blocker.\n