# RIM Animation Studio — актуальный статус 0.8.4

Срез: 2026-12-06. Основная ветка разработки: `main`. Версия 0.8.3 объединена в main. Версия 0.8.4 развивает onion-skin preview.

Этот документ является актуальным кратким источником состояния кода. Старые handoff-документы от 2026-12-05 отражают более ранние версии и не должны использоваться как описание текущей реализации без сверки с исходниками.

## Репозиторий и стек

- Отдельный продукт, не связанный runtime-кодом с мессенджером RIM.
- React 18, TypeScript 5.7, Vite 5.
- Canvas 2D и SVG-совместимая векторная геометрия.
- Zod для runtime-валидации.
- IndexedDB через `idb` для проектов и бинарных ассетов.
- Browser MediaRecorder для WebM.
- Отдельный Node.js render-worker + FFmpeg для кодирования PNG sequence в MP4/H.264.
- GitHub Actions: core/mesh/worker tests, TypeScript build, Vite build, ZIP и dist artifacts, опциональная публикация Pages.

## Реально реализовано в 0.8.3 + 0.8.4

### Редактор и рисование
- Canvas: кисть, прямоугольник, эллипс.
- Выбор, перемещение, дублирование и удаление объектов.
- Слои: видимость, блокировка, opacity.
- Инспектор геометрии, цвета, заливки, контура и трансформаций.
- PNG export текущего кадра.

### Анимация и Timeline
- Воспроизведение, скраббинг и навигация по кадрам.
- Дорожки объектов, трансформаций персонажей и скелетных поз.
- Ключи трансформаций объектов и персонажей.
- Ключи скелетных поз.
- Линейная интерполяция и easing: linear, ease-in, ease-out, ease-in-out.
- Ограниченная undo/redo history.
- Настраиваемый onion-skin stack: 0–4 предыдущих/следующих кадров, затухание по расстоянию, регулируемая opacity и отдельные цветовые оттенки.

### Character DNA, rig и mesh
- Character DNA: имя, описание, палитра, пропорции, волосы, глаза, одежда, аксессуары, reference asset IDs, lock.
- Доменный Character Lock в `updateCharacterDNA`: содержимое заблокированной записи не меняется, пока отдельной операцией не выполнена разблокировка.
- Стандартный 16-костный humanoid rig.
- Валидация топологии скелета, FK, двухкостный IK с отчётом о недостижимой цели, интерполяция sparse pose keyframes.
- Редактор выбора костей и вращения выбранной кости.
- Weighted vector mesh, линейная blend-деформация, базовый humanoid mesh template, операции вершин/весов/полигонов и mesh QC.
- Mesh Authoring Panel — базовый редактор, не профессиональный Character Studio.

### Экспорт и хранение
- Browser WebM export с ограничениями браузера и возможностью отмены.
- Отдельный защищённый токеном Node render-worker принимает PNG frames и запускает FFmpeg.
- Worker ограничивает размеры кадров/заданий, число активных заданий, место на диске, время рендера и срок хранения; операции по одному заданию сериализуются.
- IndexedDB: проекты и отдельная библиотека файлов; оценка quota и запрос persistent storage.
- Формат `.rimanim`, schemaVersion 1; skeleton, mesh и новые keyframe поля добавлялись как optional для совместимости старых проектов.

## Что остаётся незавершённым

- Полноценный Character Studio: части тела/лица/одежды как редактируемые сущности, pivots, z-order и библиотека ракурсов/мимики.
- Рисовальные инструменты профессионального уровня: Bezier pen, маски, выделение, трансформации перспективы, растровые кисти и текстуры.
- Timeline: полноценное копирование/вставка ключей, масштабирование/прокрутка временной шкалы, расширенный onion skin, клипы и snapping-сетка.
- Полноценная authoring-система рига: создание/удаление костей, drag IK targets, constraints beyond joint angle limits, animation clips/blending.
- Scene/Camera: storyboard, shot sequencing, camera tracks, pan/zoom/cuts, parallax.
- Проектно-осведомлённый render pipeline: единый evaluator проекта для preview и offline render, PNG sequence generation, direct project-to-worker pipeline, durable render queue/resume.
- Cloud storage/sync/backup между устройствами.
- MCP server, AI Director, project memory и визуальный Quality Control.
- Browser E2E и visual regression tests; текущие тесты в основном доменные и worker integration tests.
- Звук и lip sync намеренно не входят в текущий milestone.

## Важные технические риски

1. `src/App.tsx` остаётся крупным orchestration-компонентом (~44 KB). Новую доменную логику не добавлять туда; извлекать bounded contexts постепенно.
2. `schemaVersion: 1` пока сохраняется ради совместимости, но требуется дисциплинированная стратегия миграций при первом несовместимом изменении.
3. IndexedDB локальна для браузерного профиля. Persistent storage — только запрос к браузеру, не облачная копия и не гарантия от потери данных.
4. Worker кодирует переданную PNG sequence, но не открывает `.rimanim` и не рендерит rigged project сам.
5. Нет полноценной browser E2E/visual regression проверки. Успешные core tests и build не доказывают корректность всех pointer/touch сценариев.
6. Старые handoff-документы содержат устаревшие описания. Сначала проверять `package.json`, `README.md`, дерево файлов и последний CI.

## Результаты проверок

Для локальной/CI проверки:
```bash
npm ci
npm run test:all
npm run typecheck
npm run build
```

GitHub Actions workflow выполняет полный `test:all`, TypeScript/Vite build, упаковку source ZIP и dist. Последний проверенный main workflow перед изменениями: run #123, SUCCESS. Каждый PR должен пройти полный workflow до merge.

## Ближайший приоритет

1. Завершить touch/pointer-friendly редактирование Timeline: перемещение ключей по дорожкам, защита занятых кадров и границ сцены, тесты.
2. Добавить browser smoke tests для drag/touch timeline, onion-skin preview, сохранения, reload и импорта.
3. Затем развивать Character Studio: parts, pivots, layer order, approved visual DNA и multi-view model.
4. После этого вынести deterministic scene evaluator и соединить его с render queue.
5. MCP/AI Director строить поверх проверенных domain commands, с dry-run, scopes и audit log.

## Протокол дальнейшей работы

- Всегда начинать с актуального SHA `main`.
- Работать в feature branch и PR.
- Не перезаписывать один файл параллельными вызовами.
- Не менять формат без миграций и тестов старых проектов.
- Не объявлять функцию завершённой по наличию UI или типов: нужны domain tests и интеграционные проверки.
- Не заявлять 30 минут работы, если время не измерялось.
- Не заявлять deploy успешным, если Pages deployment step был skipped.
