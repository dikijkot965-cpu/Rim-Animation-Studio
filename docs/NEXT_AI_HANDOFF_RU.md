> **УСТАРЕВШИЙ СНИМОК СОСТОЯНИЯ.** Этот документ сохранён как историческая передача и не описывает текущую версию целиком. Перед продолжением разработки сначала прочитайте [актуальный статус 0.8.3](STATUS_0.8.3_RU.md), затем проверьте HEAD, исходники и GitHub Actions. Не повторяйте функции, уже перечисленные как реализованные в актуальном статусе.

# RIM Animation Studio — передача следующей нейросети

Дата снимка: 2026-12-05  
Репозиторий: https://github.com/dikijkot965-cpu/Rim-Animation-Studio  
Основная ветка: `main`  
Приложение: https://dikijkot965-cpu.github.io/Rim-Animation-Studio/  
Текущая версия исходников: **0.4.1 (onion-skin preview)**

## 1. Цель продукта

Продолжать разработку самостоятельной гибридной 2D animation production studio RIM Animation Studio. Это не демо-страница и не одноразовый прототип. Цель — модульный редактор, в котором можно создавать и поддерживать визуально последовательных персонажей, собирать сцены, анимировать их, управлять камерой, проверять результат и рендерить готовые ролики.

Ожидаемые подсистемы:
- React/TypeScript editor UI;
- Canvas/SVG drawing engine;
- Character DNA и Character Lock;
- многодорожечный timeline, keyframes, кривые интерполяции;
- skeletal rigging, bones, IK/FK;
- onion skin;
- Scene Studio, camera, backgrounds, shot sequencing;
- audio/timing tools;
- deterministic frame renderer и FFmpeg export;
- render queue с возобновлением задач;
- AI Director для планирования сцен и анимационных действий;
- отдельный MCP server с аутентификацией, разрешениями и аудитом;
- automated Quality Control;
- версионируемый формат .rimanim, миграции и asset package.

## 2. Что реально существует сейчас

Текущая реализация — ранняя, но работающая основа редактора:
- React 18, TypeScript 5, Vite 5;
- Canvas 2D: кисть, прямоугольник, эллипс;
- выбор, перемещение, дублирование и удаление объектов;
- слои: видимость, блокировка, opacity;
- сцены и локальный список проектов;
- timeline scrub/playback;
- object transform keyframes: x/y, rotation, scale, opacity;
- easing: linear, ease-in, ease-out, ease-in-out;
- onion skin: соседние кадры, переключатель в UI, разные оттенки предыдущего/следующего кадра;
- bounded undo/redo history;
- Character DNA record и ручной lock toggle;
- IndexedDB autosave, import/export .rimanim, Zod validation;
- PNG export текущего canvas;
- core tests, TypeScript check и Vite production build в GitHub Actions.

## 3. Чего пока НЕТ — не выдавать за реализованное

- настоящей костной системы / bone editor;
- IK/FK solver;
- полноценной многодорожечной временной шкалы и редактирования ключей мышью;
- полноценного редактора свойств и трансформационных гизмо;
- камеры, shot list, переходов и сцено-переходов;
- аудиодорожек, waveform и синхронизации губ;
- deterministic offline renderer и MP4/WebM export;
- render queue, resumable jobs;
- MCP server;
- AI Director и генерации действий/сцен;
- automated visual QC;
- production asset manager, reference library и полноценного character reference matching.

Не называй продукт MIT-level, production-ready или полноценной студией без измеримых критериев, тестов и реальной проверки. «MIT-level» не является техническим стандартом сертификации; переводить цель в критерии качества: типизация, архитектура, тестовое покрытие, безопасность, производительность, воспроизводимые сборки, документация, миграции и UX.

## 4. Архитектура и ключевые файлы

- `src/App.tsx` — пока ещё большой application shell; следующий этап — разрезать его на feature components/hooks без изменения поведения.
- `src/editor/CanvasStage.tsx` — canvas drawing, pointer interaction, hit testing, frame rendering и onion skin.
- `src/core/types.ts` — доменные типы проекта, сцены, слоёв, объектов и Character DNA.
- `src/core/projectSchema.ts` — Zod schema для .rimanim schema v1.
- `src/core/projectMutations.ts` — чистые мутации проекта и keyframes.
- `src/core/history.ts` — bounded undo/redo.
- `src/animation/interpolate.ts` — transform interpolation и easing.
- `src/animation/onionSkin.ts` — pure helper для соседних кадров.
- `src/storage/projectStore.ts` — IndexedDB, import/export и validation.
- `scripts/test-core.mjs` — тесты доменной логики.
- `.github/workflows/import-and-build.yml` — CI, тесты, build, release artifacts и условный Pages deploy.

Архитектурные инварианты:
1. Character DNA отделён от экземпляров персонажа в сцене.
2. Объекты принадлежат конкретным слоям.
3. Изменение одного объекта/кадра не должно переписывать посторонние данные.
4. Заблокированный слой нельзя менять ни через UI, ни через автоматизированную мутацию.
5. Формат проекта versioned; несовместимые изменения требуют явных миграций.
6. Рендер должен быть детерминированным; длительные jobs — идемпотентными и возобновляемыми.
7. Новая функция не считается готовой без автоматических тестов.
8. Не ломать старые проекты schema v1; новые поля добавлять optional, если это возможно.

## 5. Команды проверки

Требуется Node.js >=20 и npm >=10:
```bash
npm ci
npm run test:core
npm run typecheck
npm run build
```

В GitHub Actions build использует Node 22 и base path `/Rim-Animation-Studio/`. Не убирать тесты и не маскировать ошибки сборки.

## 6. GitHub workflow и правила публикации

Работать в `dikijkot965-cpu/Rim-Animation-Studio`, ветка `main`. Перед изменениями получать актуальный файл и SHA. Не перезаписывать файлы устаревшими версиями. Предпочитать небольшие тематические коммиты или PR. После публикации:
1. проверить workflow run;
2. проверить core tests;
3. проверить typecheck/build;
4. проверить Pages deploy, если включён;
5. только после этого сообщить, что версия опубликована.

GitHub Pages workflow зависит от repository variable `RIM_PAGES_ENABLED=true` и Pages Source = GitHub Actions. Не заявлять, что Pages deployed, если шаг Deploy Pages не прошёл.

Не хранить токены/API keys в исходниках. MCP должен иметь явные scopes, подтверждение опасных действий и audit log.

## 7. Приоритетный план следующей разработки

**P0 — надёжность и декомпозиция**
- проверить, что workflow README/version metadata синхронизированы;
- разбить App.tsx на Timeline, LayerPanel, CharacterPanel, CanvasToolbar, ProjectHeader;
- добавить unit tests на project mutations, selection/hit test и history;
- исправить hit testing для rotation/scale;
- добавить autosave recovery и conflict handling;
- проверить мобильную ширину/Android touch UX.

**P1 — реальный timeline**
- отдельные tracks для каждого слоя/объекта;
- видимые keyframe markers;
- выбор, перемещение, копирование и удаление ключей;
- редактирование ключа и текущего значения transform;
- frame snapping, zoom, scroll, range selection;
- easing curve editor, а не только выпадающий список;
- keyboard shortcuts и доступность.

**P2 — Character Studio и rigging**
- skeleton graph, bones, pivots;
- parent/child transform hierarchy;
- FK chain evaluation;
- 2D IK solver с тестами singular/degenerate cases;
- skinning/deformation strategy;
- rig presets и character lock validation;
- сохранить независимость Character DNA и scene instances.

**P3 — Scene/Camera/Audio**
- camera transform и camera keyframes;
- shot/scene timeline;
- backgrounds, parallax;
- audio tracks, waveform, frame-accurate sync;
- scene transition rules.

**P4 — Renderer**
- отделить render engine от React UI;
- deterministic render snapshots;
- PNG sequence;
- FFmpeg через отдельный процесс/worker, не пытаться исполнять FFmpeg внутри Cloudflare Worker;
- queue, retry, resumability, progress, cancellation;
- golden-frame visual regression.

**P5 — AI/MCP**
- MCP server как отдельный пакет/процесс;
- typed tool schemas и permission scopes;
- dry-run/preview перед применением команд;
- audit log и undoable transactions;
- AI Director выдаёт структурированный scene plan, а не произвольный код;
- модель не должна напрямую переписывать проект мимо schema/mutation layer;
- добавить provider abstraction, budgets, retries, fallback, prompt/version tracking.

## 8. Рабочий режим следующей нейросети

Не трать генерацию на длинные обещания, повторение ТЗ и заявления «работал 30 минут». В каждой итерации:
1. сообщи кратко, что проверено;
2. выбери один связный блок, который можно довести до рабочего состояния;
3. изучи реальные файлы и зависимости;
4. реализуй код + тесты + документацию;
5. проверь результат командами CI;
6. опубликуй в GitHub;
7. приложи commit SHA, workflow run и фактический статус Pages;
8. перечисли, что ещё не сделано.

Не создавать искусственные таймеры, не утверждать о фоновом выполнении и не маркировать невыполненные функции как готовые. Если инструмент недоступен, прямо обозначить ограничение и продолжить доступными средствами.

## 9. Первая задача следующей нейросети

Начать с аудита актуального `main` и workflow после v0.4.1. Затем реализовать **P0 reliability/decomposition** или **P1 timeline keyframe editor** — выбрать по фактическому состоянию кода, а не по этому документу вслепую. Сначала получить точный head SHA, проверить открытые PR и CI. Не делать full rewrite.
