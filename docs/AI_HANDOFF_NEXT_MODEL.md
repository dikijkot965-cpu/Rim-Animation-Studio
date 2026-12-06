> **УСТАРЕВШИЙ СНИМОК СОСТОЯНИЯ.** Этот документ сохранён как историческая передача и не описывает текущую версию целиком. Перед продолжением разработки сначала прочитайте [актуальный статус 0.8.3](STATUS_0.8.4_RU.md), затем проверьте HEAD, исходники и GitHub Actions. Не повторяйте функции, уже перечисленные как реализованные в актуальном статусе.

# Передача проекта следующей нейросети — RIM Animation Studio

Дата среза: 2026-12-05  
Репозиторий: https://github.com/dikijkot965-cpu/Rim-Animation-Studio  
Основная ветка: `main`  
Публичный адрес GitHub Pages: https://dikijkot965-cpu.github.io/Rim-Animation-Studio/  
Последняя заявленная версия: `0.5.0` — drawing controls, object inspector and keyframe editing  
Известный v0.4.0 release commit: `a9380c45aa6f2be6b435e15a4ba508b8290c4af1`  
Последующий hotfix: `6eed8ee3fd53e42bc186ebfb449abce477550304`  
В v0.5.0 добавлены настройки рисования, инспектор объектов и операции редактирования ключей. Проверяй текущий HEAD и CI перед дальнейшей работой.

> Это инженерная передача фактического состояния, а не заявление о готовности продукта. Перед любым изменением обязательно заново проверь HEAD ветки main, GitHub Actions и опубликованный сайт. История отдельных результатов коннектора могла индексироваться с задержкой.

---

## 1. Миссия продукта

Создать самостоятельную гибридную 2D animation production studio — RIM Animation Studio. Это не просто рисовалка и не оболочка над генератором картинок. Цель — единая среда, где можно:

1. Создавать и редактировать персонажей с постоянной внешностью.
2. Рисовать фон, объекты, реквизит и сцены.
3. Собирать персонажа из частей, управлять скелетом и суставами.
4. Анимировать персонажей и объекты по таймлайну.
5. Управлять камерой, планами, сценами и переходами.
6. Получать помощь AI Director для постановки и рутинных действий.
7. Управлять проектом через MCP с явными разрешениями.
8. Рендерить кадры и видео с повторяемым результатом.
9. Проверять непрерывность персонажей и техническое качество.
10. Сохранять переносимый проект, который можно открыть на другом устройстве.

Ключевое требование: **Character Lock / Character DNA**. У персонажа должна быть единая каноническая модель внешности, пропорций, палитры, одежды, деталей и референсов. Сцены не должны незаметно менять его дизайн. AI не должен произвольно перепридумывать уже утверждённые элементы.

Продукт должен быть модульным, тестируемым, пригодным для постепенного развития. Не превращать всё в один гигантский React-компонент. Не переписывать проект целиком без доказанной необходимости.

## 2. Текущий технологический стек

Подтверждён по package.json:

- React 18.3.1, React DOM 18.3.1.
- TypeScript 5.7.3.
- Vite 5.4.14.
- Zod 3.24.1 для проверки структуры проекта.
- idb 8.0.2 для IndexedDB.
- lucide-react 0.468.0.
- Node.js >=20, npm >=10; GitHub Actions использует Node 22.

Текущая сборка — клиентское веб-приложение. Не считать Cloudflare Worker подходящей средой для тяжёлого FFmpeg-рендеринга. Рендерер видео планировать как отдельный процесс/worker/серверную задачу с очередью, ограничениями памяти и повторным запуском.

## 3. Что реально реализовано в v0.4.0

### Редактор и холст
- Canvas 2D.
- Инструменты: кисть/путь, прямоугольник, эллипс.
- Выбор и перемещение объектов.
- Выделение объекта и базовый hit testing.
- Отрисовка трансформаций по текущему кадру.
- Прозрачность объекта и слоя.
- Видимость и блокировка слоёв.

### Проект и сцены
- Проект `.rimanim` как JSON.
- Размер холста по умолчанию 1920×1080, 24 FPS.
- Сцены, слои, объекты.
- Создание сцены и слоёв.
- Дублирование и удаление слоёв.
- Импорт/экспорт проекта.
- Локальное сохранение через IndexedDB.
- Автосохранение с debounce.
- Экспорт текущего кадра в PNG.
- Настраиваемые толщина кисти, цвет контура и цвет заливки прямоугольников/эллипсов.
- Инспектор объекта: x/y, width/height, opacity, rotation, scaleX/scaleY, stroke, fill и strokeWidth.
- Панель ключей выбранного объекта: переход к ключу, сдвиг на один кадр, удаление.
- Изменение анимированных transform properties создаёт/обновляет ключ на текущем кадре.

### Анимация
- Таймлайн, скраббинг и базовое воспроизведение.
- Onion Skin toggle показывает предыдущий и следующий кадр разными оттенками с фиксированной прозрачностью; диапазон ограничен границами сцены. Это adjacent-frame preview, не настраиваемый многокадровый onion-skin stack.
- Transform keyframes объектов: x/y, rotation, scaleX/scaleY, opacity.
- Интерполяция трансформаций.
- Угловая интерполяция по кратчайшему пути.
- Easing: linear, ease-in, ease-out, ease-in-out.
- Настройка easing для ключа выбранного объекта на текущем кадре.
- Создание ключевого кадра.
- История undo/redo с ограничением 80 состояний.

### Character DNA
- Есть базовая структура CharacterDNA.
- Хранятся имя, описание, палитра, пропорции, волосы, глаза, одежда, аксессуары, ссылки на referenceAssetIds и флаг locked.
- Это пока паспорт/метаданные персонажа, а не полноценный визуальный Character Studio, не редактор векторных частей и не система автоматического контроля внешности.

### Тестирование
- `npm run test:core`: Node smoke tests, которые отдельно компилируют core TypeScript и проверяют фабрику проекта, интерполяцию, easing, историю и операции изменения объектов.
- `npm run build`: включает TypeScript project build через `tsc -b` и production build Vite.
- Не путать успешную сборку с полноценным QA. Сейчас нет полноценного набора браузерных E2E-тестов, визуальных регрессионных тестов и тестов производительности больших сцен.

## 4. Что НЕ реализовано — не выдавать за готовое

Следующие функции — план, а не текущие возможности:

- Полноценный Character Studio с редактором частей тела/лица/одежды.
- Слои частей персонажа, pivots, rig editor, bones, constraints.
- Скелетная анимация, IK/FK, inverse kinematics.
- Расширенный onion skin с настраиваемым количеством кадров, прозрачностью и оттенками; удобное покадровое управление ключами.
- Полноценный графический редактор кривых и bezier curves.
- Анимация камеры, фокусные расстояния, pan/zoom, camera cuts.
- Shot/scene sequencing, переходы, storyboard и animatic.
- Audio timeline, синхронизация речи и звука.
- Render queue, рендер изображений/видео, FFmpeg pipeline.
- MCP server и безопасный набор инструментов для внешних агентов.
- AI Director и автоматическое планирование сцен.
- Автоматический визуальный QC и Character Consistency QC.
- Asset manager, импорт SVG/PSD/изображений и управление зависимостями.
- Совместная работа/облачные проекты и контроль версий ассетов.

## 5. Структура кода и важные файлы

- `src/App.tsx` — сейчас основной application shell и большая часть editor orchestration. Это узкое место по поддерживаемости; постепенно извлекать модули, не ломая поведение.
- `src/editor/CanvasStage.tsx` — Canvas 2D preview, отрисовка объектов, ввод pointer events, hit testing и перемещение.
- `src/core/types.ts` — типы проекта, сцен, слоёв, объектов, CharacterDNA и keyframes.
- `src/core/projectSchema.ts` — Zod schema для проверки импортируемого/сохраняемого проекта.
- `src/core/projectMutations.ts` — чистые операции над проектом: движение объекта, добавление ключа, настройка easing.
- `src/core/history.ts` — ограниченная undo/redo history.
- `src/animation/interpolate.ts` — функции интерполяции и easing.
- `src/storage/projectStore.ts` — IndexedDB, сохранение, список проектов, импорт и экспорт.
- `scripts/test-core.mjs` — core smoke tests.
- `docs/ARCHITECTURE.md` — архитектурные решения.
- `docs/PROJECT_FORMAT.md` — формат проекта.
- `.github/workflows/import-and-build.yml` — CI, build, ZIP artifacts и условный GitHub Pages deploy.

Архитектурное правило: UI-компоненты должны делегировать операции доменным модулям. Не добавлять новые доменные алгоритмы прямо в App.tsx.

## 6. Формат проекта и совместимость

Текущий документ:
- `format: "rimanim"`
- `schemaVersion: 1`
- settings, characters, scenes.
- В сцене находятся layers и scene characters.
- DrawingObject может иметь optional keyframes.
- У keyframe есть easing (optional), поэтому старые keyframes без easing должны продолжать читаться как linear.

Критические правила:
1. Не ломать чтение старых v1 файлов.
2. Любое несовместимое изменение — новая schemaVersion и явная миграция.
3. Не выбрасывать неизвестные/неподдерживаемые данные молча.
4. Проверять конечность чисел, диапазоны, уникальность идентификаторов и ссылочную целостность.
5. Для внешних файлов ограничивать размер и валидировать MIME/формат до декодирования.
6. Большие медиафайлы со временем вынести в asset package с content hash; в manifest оставить стабильные asset IDs.
7. Сохранение должно быть атомарным насколько позволяет IndexedDB; не показывать «сохранено», пока транзакция не завершилась.

## 7. Архитектура, к которой нужно прийти

Рекомендуемые bounded contexts:

- `core/project`: проект, миграции, schema validation, domain events.
- `core/scene`: сцены, shot metadata, layer graph.
- `core/assets`: ассеты, хеши, импорт, thumbnails, asset references.
- `editor/canvas`: viewport, tools, selection, hit testing.
- `editor/timeline`: tracks, clips, keyframes, snapping, playback.
- `editor/character`: character editor, visual DNA, rig editor.
- `animation/2d`: transform tracks, interpolation, easing.
- `animation/rig`: skeleton, bones, constraints, IK/FK.
- `animation/evaluation`: детерминированное вычисление состояния сцены на frame N.
- `render/core`: scene snapshot → frame; не зависит от React.
- `render/queue`: задания, статусы, retry, progress, cancellation.
- `render/video`: кодирование через FFmpeg вне Cloudflare Workers.
- `ai/director`: планирование, подсказки, команды только через разрешённые tool interfaces.
- `mcp/server`: отдельный MCP процесс/пакет, schemas, auth, scopes, audit.
- `qa/visual`: consistency checks, missing assets, off-canvas, invalid rigs, render comparison.

Главный технический принцип: **один deterministic scene evaluator**. Preview на холсте и offline renderer должны вычислять один и тот же scene state для одного проекта и номера кадра. Не реализовывать отдельную логику анимации в UI и в рендерере.

## 8. Рекомендуемая последовательность разработки

### Этап 0 — стабилизация текущей основы
- Проверить актуальный main и Actions.
- Проверить соответствие package.json, lockfile, README, workflow и release archive.
- Исправить устаревший commit message в workflow (там ещё встречается v0.3.0).
- Выделить чистые доменные функции из App.tsx.
- Добавить тесты на schema compatibility и проектные mutations.
- Добавить Playwright browser smoke test: открыть редактор, создать объект, переместить, поставить keyframe, сохранить, reload, импортировать экспортированный проект.
- Проверить мобильную адаптацию, поскольку пользователь часто работает с Android.

### Этап 1 — полноценный Timeline MVP
- Отдельная модель track/keyframe.
- Видимые ключи на дорожках объектов.
- Выбор ключа мышью/touch.
- Перетаскивание ключа по времени.
- Удаление и дублирование ключа.
- Копирование/вставка ключей.
- Вставка ключа с вычислением текущей позы.
- Onion skin (предыдущие/следующие кадры) как визуальный слой, не записываемый в проект.
- Zoom/scroll timeline, playhead, snapping.
- Отдельные тесты для каждой mutation.

### Этап 2 — Character Studio
- Asset/reference panel.
- Канонический character manifest.
- Редактор частей персонажа и pivots.
- Слои частей, z-order, anchors.
- Character lock: сравнение утверждённых полей и запрет случайной перезаписи.
- Экземпляр персонажа в сцене должен ссылаться на Character DNA, а не копировать произвольные данные.
- Тесты: персонаж остаётся тем же между сценами, правки одной сцены не портят исходный DNA.

### Этап 3 — Skeletal animation
- Bone graph с parent-child constraints.
- Transform hierarchy.
- Local/world coordinates.
- Rig validation (циклы, orphan bones, invalid weights).
- FK.
- 2D IK для цепей с понятными ограничениями.
- Skinning/deformation: выбрать подходящий подход (mesh/weighted bones или cutout rig) после технического прототипа.
- Animation clips и blending.
- Deterministic frame evaluator.
- Regression fixtures для поз и суставов.

### Этап 4 — Scene / camera / audio
- Shot list и storyboard.
- Camera viewport и camera tracks.
- Панорамирование, zoom, cuts, safe areas.
- Несколько планов/слоёв глубины.
- Audio tracks и тайминг реплик.
- Синхронизация с FPS и frame time.

### Этап 5 — Render pipeline
- Единый scene evaluator.
- Экспорт последовательности PNG.
- Проверка кадров/цветового профиля.
- FFmpeg video encoding вне Cloudflare Workers.
- Очередь с прогрессом, pause/cancel/retry, resume.
- Контроль памяти и ограничение размера задания.
- Экспорт с профилями H.264/WebM/GIF при наличии соответствующих библиотек и лицензий.
- Сравнение preview frame и rendered frame.

### Этап 6 — AI Director + MCP + QC
- AI Director сначала только планирует и предлагает изменения.
- Каждое действие — структурированная команда с JSON schema, preview/dry-run и подтверждением опасных/массовых операций.
- MCP server отдельным пакетом, scoped permissions, audit log, no arbitrary shell.
- QC: missing assets, invalid schema, off-canvas, empty tracks, frame discontinuities, rig constraints, character DNA drift.
- AI не должен изменять утверждённый Character DNA без явного разрешения.
- Внешние модели подключать через адаптеры, не зашивать API ключи в клиент.

## 9. Оценка оставшихся 30-минутных рабочих блоков

Это планировочная оценка, а не обещание сроков. Один блок не гарантирует законченный этап: иногда большая часть времени уходит на интеграцию, отладку и CI.

- **Простой usable animation MVP** (надёжный timeline, keyframe editing, onion skin, стабильное сохранение, browser tests): ориентировочно 8–12 блоков.
- **Серьёзный 2D editor** (Character Studio, rigging, FK/IK, камера, сцены, audio basics): ещё 12–20 блоков.
- **Production-grade pipeline** (рендер-очередь, FFmpeg, MCP, AI Director, QC, производительность, импорт/экспорт, E2E и регрессии): ещё 20–35+ блоков.

Итого до широкой цели: ориентир **40–67+ рабочих блоков по 30 минут**, то есть 20–34+ часа эффективной инженерной работы, вероятно больше при сложных интеграционных дефектах. Это не число «генераций модели» с гарантированным результатом: контекст, доступ к инструментам, лимиты и реальные CI-ошибки могут менять темп. Не обещать полную студию за 2–3 коротких итерации.

## 10. Обязательный рабочий протокол следующей нейросети

Перед каждым циклом:
1. Получить актуальный commit SHA ветки main.
2. Прочитать README, этот handoff, ARCHITECTURE, PROJECT_FORMAT, package.json и workflow.
3. Изучить затрагиваемые модули; не полагаться на старые summary.
4. Сформулировать одну вертикальную цель, которую можно реально закончить.
5. Создать feature branch.
6. Изменять небольшими атомарными коммитами; не делать конкурирующие записи в один файл.
7. Написать/обновить тесты вместе с кодом.
8. Запустить core tests, typecheck/build и при необходимости browser tests.
9. Открыть PR, проверить diff целиком, merge только после проверок.
10. Проверить Actions после merge; проверить Pages URL, не объявлять deploy успешным по одному факту merge.
11. Обновить changelog/README/docs, release version и artifacts синхронно.
12. В конце дать отчёт: commit SHA, список изменённых файлов, тесты с реальным результатом, workflow run, опубликованный URL и оставшиеся дефекты.

Нельзя:
- Заявлять «30 минут работал», если непрерывное время не измерялось.
- Заявлять, что функция реализована, если есть только типы/макет.
- Заявлять MIT-level или production-ready без критериев, тестов, нагрузочных проверок и аудита.
- Создавать искусственные версии, меняя только номер версии.
- Писать всё в App.tsx.
- Переписывать историю/формат проекта без миграций.
- Добавлять ключи/API credentials в клиентский bundle или Git.
- Отправлять на main непроверенный код только ради количества коммитов.

## 11. Первая задача следующей нейросети

Не начинай с нового красивого экрана и не переписывай редактор. Начни с **Character Studio MVP** как законченной вертикальной функции. Перед этим укрепи timeline: полноценные tracks, touch drag keyframes, snapping и browser smoke tests.

1. Извлеки timeline state/operations из App.tsx в `src/editor/timeline/`, не ломая уже добавленные keyframe strip операции.
2. Добавь duplicate/copy/paste keyframe operations и полноценные track rows.
3. Добавь touch-friendly drag/snap и keyboard controls.
4. Реализуй onion skin с настраиваемым числом кадров и opacity/tint.
5. Покрой operations unit tests и добавь browser smoke test.
6. Проверь сохранение/перезагрузку старого schema v1 проекта.
7. Выпусти релиз только после успешного CI и фактической проверки Pages.

**Definition of Done:** пользователь может нарисовать и залить форму, изменить её свойства, создать/переместить/удалить ключи, сохранить проект, обновить страницу и продолжить редактирование без потери данных. Следующий Character Studio должен позволять собрать повторяемого персонажа из частей и привязать его к сцене.

---

## 12. Контрольные ссылки

- Repository: https://github.com/dikijkot965-cpu/Rim-Animation-Studio
- Main branch: https://github.com/dikijkot965-cpu/Rim-Animation-Studio/tree/main
- Actions: https://github.com/dikijkot965-cpu/Rim-Animation-Studio/actions
- Pages: https://dikijkot965-cpu.github.io/Rim-Animation-Studio/
- Last known v0.4.0 commit: https://github.com/dikijkot965-cpu/Rim-Animation-Studio/commit/a9380c45aa6f2be6b435e15a4ba508b8290c4af1
- Follow-up hotfix: https://github.com/dikijkot965-cpu/Rim-Animation-Studio/commit/6eed8ee3fd53e42bc186ebfb449abce477550304
