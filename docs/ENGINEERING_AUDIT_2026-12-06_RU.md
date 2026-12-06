# RIM Animation Studio — инженерный аудит

**Дата среза:** 2026-12-06  
**Репозиторий:** `dikijkot965-cpu/Rim-Animation-Studio`  
**Ветка аудита:** `main` на момент проверки; отдельные исправления выполняются в feature branch и PR.  
**Проверенная версия:** package.json 0.9.0.

## Резюме

Проект уже содержит работающий редакторский фундамент: React/TypeScript интерфейс, Canvas 2D, SVG mesh authoring, Character DNA, базовую скелетную анимацию, timeline, IndexedDB, PNG/WebM экспорт и отдельный FFmpeg worker. Это не пустой макет.

При этом текущая реализация ещё не соответствует определению RIM Animation Studio 1.0 из полного ТЗ. Самые крупные отсутствующие части — единый вычислитель сцены, профессиональная Character Studio, Scene/Camera Studio, прямой project-to-render pipeline, очередь с восстановлением, MCP Server и AI Director.

## Сильные стороны

1. **Технологическая база:** React 18, TypeScript strict mode, Vite, Zod runtime validation, небольшое число зависимостей.
2. **Формат проекта:** отдельная схема `.rimanim`, явная версия schemaVersion 1, проверка ссылочной целостности между сценами и Character DNA.
3. **Персонажи:** Character DNA хранится отдельно от экземпляров персонажа в сцене; предусмотрена блокировка и явное разблокирование.
4. **Анимация:** keyframes, easing для объектных трансформаций, FK, двухкостный IK, joint limits, интерполяция поз и weighted mesh skinning.
5. **Mesh QC:** проверяются ID, ссылки, веса, геометрические вырождения, самопересечения и некорректные стили.
6. **Редактор:** Pointer Events, touch drag, SVG viewport и базовые Canvas-инструменты.
7. **Хранение:** IndexedDB, проверка схемы при сохранении/загрузке, оценка квоты и запрос persistent storage.
8. **Рендер-воркер:** bearer token, ограничения размеров и количества кадров, последовательная загрузка, идемпотентные повторы, квоты, таймаут FFmpeg, SHA-256 результата и сериализация конкурентных операций.
9. **Тестирование:** отдельные core, mesh и worker тестовые наборы; TypeScript и production build входят в проверочный процесс релиза 0.9.0.

## Слабые стороны и риски

### P0 — блокирующие архитектурные пробелы

- Нет полноценного детерминированного Scene Evaluator, который был бы единым источником истины для preview, инспекции кадра и offline rendering.
- Нет сквозного конвейера `.rimanim → frame renderer → PNG sequence → FFmpeg worker → MP4`. Worker пока принимает уже готовые PNG и сам проект не вычисляет.
- Нет MCP Server и проверенного набора domain commands, поэтому ChatGPT пока не может управлять всеми функциями студии через стандартизированный интерфейс.
- Нет AI Director, производственной очереди, проектной памяти и возобновления многоэтапной задачи между сессиями.

### P1 — функциональные пробелы

- Character DNA пока не является полноценной редактируемой моделью: отсутствует полная иерархия частей тела/лица, pivots, facial rig, библиотека выражений и ракурсов.
- Нет полноценной Scene Studio, библиотеки декораций, Camera Engine, storyboard и shot sequencing.
- В текущем offline renderer персонажи выводятся после прохода по всем слоям сцены. Это означает, что обычные foreground-слои не могут корректно перекрывать персонажей; нужен единый порядок композитинга с явным z-order для слоёв и character instances.
- Drawing Engine пока ограничен базовыми фигурами/кистью и SVG mesh; нет полного набора кривых Безье, масок, растровых кистей и сложного выделения.
- Скелетная система не заменяет профессиональную систему деформаций с corrective shapes и полноценным редактором произвольных ригов.
- Нет browser E2E и visual regression suite, включая проверку мобильных Pointer Events.

### P2 — сопровождаемость и эксплуатация

- `src/App.tsx` — крупный orchestration-компонент (около 44 KB исходного текста). Новую бизнес-логику нельзя продолжать размещать в нём; требуется постепенное выделение модулей.
- IndexedDB локален для браузерного профиля. Автоматической облачной синхронизации и удалённых резервных копий нет.
- Browser WebM export зависит от поддержки браузера и реального времени записи; это не надёжная замена offline MP4 pipeline.
- Worker хранит задания на диске, но полноценное восстановление состояния после перезапуска процесса и долговременная облачная очередь ещё не реализованы.
- Нужна проверка воспроизведения/экспорта на реальных мобильных браузерах, а не только компиляции.

## Выполненный следующий этап: Scene Evaluator и композитинг

В feature branch `feat/scene-evaluator-compositor-offline-frames` реализованы и покрыты регрессионными тестами:
- единый чистый `evaluateSceneFrame` для вычисления объектов, трансформаций персонажей и позы на конкретном кадре;
- `zIndex` для слоёв и экземпляров персонажей с обратной совместимостью старых проектов;
- единый композитинг персонажей между фоновыми, средними и передними слоями как в preview, так и в offline export;
- общие вычисления transform для DrawingObject в редакторе и экспорте;
- сортировка mesh-полигонов по их собственному layer с сохранением стабильного порядка при равных значениях;
- последовательный PNG frame pipeline: кадр кодируется и передаётся sink callback до начала следующего кадра, без накопления всей последовательности в памяти; предусмотрены AbortSignal и progress callback.
- end-to-end MP4/H.264 pipeline: создание worker job, последовательная отправка PNG, запуск FFmpeg, polling статуса, скачивание результата и удаление завершённого задания.
- строгий CORS allowlist по точным origins через `RIM_RENDER_ALLOWED_ORIGINS`; wildcard CORS не используется.
- панель MP4 в приложении: worker URL и Bearer token вводятся пользователем во время экспорта; токен не попадает в `.rimanim` или IndexedDB и очищается после операции.
- интеграционный тест с реальным HTTP worker и тестовым FFmpeg executable проверяет PNG → worker → MP4 → cleanup.

**Статус:** этап Scene Evaluator + unified compositor + offline PNG/MP4 renderer завершён и прошёл GitHub Actions. Worker остаётся отдельной инфраструктурой: для реального экспорта пользователь должен развернуть его с FFmpeg, HTTPS и точным CORS allowlist. Долговременное восстановление очереди после рестарта процесса и облачная очередь остаются будущими задачами. Подробности: `docs/RENDER_WORKER_SETUP_RU.md`.

## Исправление, начатое в рамках этого аудита

В worker прежняя проверка PNG подтверждала только первые 8 байт сигнатуры. Она не проверяла IHDR и размеры изображения относительно render job. Это позволяло принять файл, заявленный как PNG нужного типа, но с несоответствующими размерами, после чего передать его FFmpeg.

В PR #43 добавлена проверка:
- PNG signature;
- длина и тип первого IHDR chunk;
- положительные размеры;
- точное совпадение ширины и высоты кадра с параметрами render job.

Добавлены регрессионные тесты для malformed header и несовпадающих размеров. Проверка IHDR — ранний фильтр, а не полная декодирующая валидация PNG: окончательное декодирование по-прежнему выполняет FFmpeg.

**Статус исправления:** PR открыт; прохождение CI и merge не подтверждены на момент создания этого документа.

## Новый этап: durable render queue и MCP Server

В feature branch `feat/durable-queue-mcp-server` реализуется следующий инфраструктурный слой:

- Worker восстанавливает manifest из фактически сохранённых PNG-файлов при первом запросе после старта.
- Прерванное состояние `encoding` переводится в возобновляемое `uploading`; FFmpeg повторно запускается на полном сохранённом наборе PNG. Сам дочерний процесс после рестарта не считается продолженным.
- Добавлены endpoints списка заданий и повторного кодирования; исходные кадры не удаляются при восстановлении.
- Создан MCP server с локальным stdio и stateless Streamable HTTP транспортами; инструменты читают/атомарно записывают `.rimanim`-проекты, инспектируют сцены и Character DNA, проверяют Worker, просматривают очередь, статус, повторяют и отменяют задания. HTTP режим защищён Bearer token и exact-origin allowlist.
- Запись проекта использует SHA-256 optimistic concurrency, ограничение размера, строгие имена файлов, запрет symlink и атомарную замену; перед обновлением создаётся immutable snapshot, предусмотрен список ревизий и безопасное восстановление.
- Добавлены тесты на восстановление после рестарта и MCP tool contracts.

**Ограничение архитектуры:** текущая очередь — надёжное файловое хранилище для одного Worker с постоянным диском, а не распределённый multi-replica scheduler. Для нескольких worker-инстансов необходима транзакционная БД с leases/heartbeats. MCP server поддерживает локальный stdio и удалённый Streamable HTTP; HTTP endpoint требует HTTPS reverse proxy, Bearer token, CORS allowlist и регистрации в MCP host. Само развёртывание и подключение к ChatGPT не выполнены. Эти инфраструктурные подключения не считаются выполненными автоматически.

Подробности и конфигурация: `docs/MCP_AND_DURABLE_QUEUE_RU.md`.

## Рекомендуемый порядок развития

1. Детерминированный Scene Evaluator и тесты одинакового результата для preview/frame export.
2. Сквозной offline renderer с bounded memory, отменой, прогрессом и PNG frame cache.
3. Надёжный render queue: durable state, retry policy, resume/recovery после рестарта.
4. Character Studio: semantic body parts, pivot hierarchy, z-order, expressions, views, facial controls.
5. Scene Graph, reusable sets/props и Camera Engine.
6. Browser E2E и visual regression на desktop/mobile.
7. MCP Server поверх domain commands с JSON Schema, auth scopes, dry-run, audit log, undo и batch tools.
8. AI Director: storyboard → scene plan → assets → animation → QC → render, с checkpoint/resume и project memory.
9. Облачное хранилище/синхронизация и управление доступом — после стабилизации локального формата и renderer.

## Правила инженерной работы

- Не менять schemaVersion без миграции и тестов совместимости.
- Не дублировать вычисление анимации между editor и renderer.
- Не считать наличие кнопки или типа данных доказательством готовой функции.
- Каждую новую команду строить на доменной операции, которую можно тестировать отдельно от UI.
- Любой рендер должен иметь ограничения памяти, размеров, времени и дискового пространства.
- Сначала feature branch + PR + CI; публикацию считать успешной только после подтверждённого Pages deployment.


## Дополнение: подтверждённый статус после PR #45–#47

Предыдущие разделы документа фиксируют исходный аудит и историю этапов. После их написания в `main` объединены:

- PR #45: единый Scene Evaluator, z-order compositor и последовательный PNG frame pipeline.
- PR #46: end-to-end MP4 worker pipeline с потоковой загрузкой PNG, FFmpeg и cleanup.
- PR #47: durable render queue recovery, MCP stdio/Streamable HTTP, инструменты управления проектами, immutable snapshots и restore.

GitHub Actions для merge commit PR #47 завершился успешно (run #202): core, mesh, Worker, MCP, end-to-end render integration, TypeScript strict build, Vite production build и GitHub Pages deployment.

### Текущая реализация AI Director / headless

В следующем этапе добавляется:

- `studio_create_scene_from_plan`: декларативное создание новой сцены через MCP с проверкой лимитов, геометрии, цветов, keyframes и optimistic concurrency; перед изменением создаётся snapshot.
- `studio_render_scene_svg`: детерминированный headless SVG render одного кадра для векторных слоёв; учитываются transform keyframes, easing, opacity и zIndex.

Это первая headless render ступень, не финальный offline renderer: сцены с Character instances пока отклоняются, потому что rig/mesh skinning остаётся browser Canvas кодом. SVG кадр не равен PNG/MP4. Для полного project-to-MP4 конвейера ещё необходимы headless rasterization, перенос общего Character rig/mesh renderer, PNG upload и интеграция с FFmpeg Worker.

### Следующие P0/P1 задачи

1. Общий render backend, который даёт пиксельно согласованные browser preview и headless frame output.
2. Headless rasterization SVG/vector + character rig/mesh с PNG output.
3. MCP batch rendering с ограничением памяти, отменой, прогрессом и возобновлением после перезапуска.
4. AI Director storyboard/shot planning и безопасное применение плана к существующим проектам, не только создание новой сцены.
5. Browser E2E и visual regression tests на эталонных кадрах.
6. Production deployment MCP и Render Worker с persistent storage, HTTPS, секретами и health monitoring.

Не считать MCP подключённым к ChatGPT или FFmpeg Worker развёрнутым, пока отдельный deployment и клиентская регистрация не проверены.


## Дополнение: headless PNG и MP4 через MCP

В ветке `feat/headless-png-mp4-render-pipeline` реализуется следующий уровень сквозного рендера:

- Отдельный Node.js software rasterizer создаёт RGBA кадр и кодирует PNG встроенным `node:zlib`, без браузера, DOM, Canvas или дополнительных npm-зависимостей.
- На кадр выделяется один pixel buffer и один PNG scanline buffer; все кадры не копятся в памяти.
- Добавлены жёсткие пределы: 3840×2160, 5 000 объектов, 50 млн raster operations на кадр, 2 GiB на итоговый MP4.
- MCP `studio_render_scene_to_mp4` последовательно рендерит PNG, загружает кадры в durable Render Worker, ожидает FFmpeg и потоково сохраняет MP4 в `.rim-renders/<project>/<scene>.mp4`.
- `render_job_download` позволяет забрать готовый MP4 после разрыва исходного MCP вызова.
- Ошибочные/прерванные jobs сохраняются в durable Worker queue; успешная загрузка MP4 позволяет удалить завершённое задание.
- Добавлены тесты PNG signature/IHDR/pixel data и end-to-end MCP → PNG → authenticated Worker → fake FFmpeg → MP4 file.

**Граница реализации:** headless rasterizer пока обрабатывает только vector-only сцены (rect/ellipse/path). Сцены с персонажами намеренно отклоняются: weighted mesh skinning и skeleton renderer ещё не портированы из browser Canvas. Нет subpixel antialiasing, поэтому пиксельная идентичность с браузерным Canvas пока не заявляется. Для production-quality мультфильма следующим обязательным этапом является перенос Character rig/mesh renderer и построение общих browser/headless golden-frame regression tests.


## Дополнение: headless Character DNA renderer

В следующем слое headless rendering добавлен Node-порт Character DNA pipeline:

- parent-first skeleton evaluation с joint limits, attachment points, proportion-adjusted bone lengths и sparse pose keyframes/easing;
- weighted linear-blend skinning: bind-space inverse bone transform, proportion-aware longitudinal scaling и weighted world-space vertex blend;
- mesh polygon fill/stroke и стабильный порядок polygon layers;
- процедурный character fallback: limbs, shoes, torso, neck, hands, head, hair silhouette, eyes и mouth;
- scene compositor теперь сортирует слои и персонажей по общему zIndex, как editor Scene Evaluator;
- MP4 MCP pipeline больше не отказывает персонажам: PNG кадры включают skeleton/mesh characters.

Пока это не pixel-perfect порт Canvas renderer: растеризация без subpixel antialiasing, некоторые procedural curves аппроксимируются полигонами, non-uniform stroke scaling приближённая. Нужны golden-frame tests против browser Canvas на нескольких позах, proportions, weighted mesh, rotations, occlusion и крайних координатах. SVG tool остаётся vector-only; персонажи поддерживаются PNG/MP4 pipeline.
## Дополнение: фактический бюджет растеризации и проверка топологии mesh (PR #51)

В `main` объединён этап, закрывающий важный пробел в ограничении вычислительной нагрузки headless renderer.

### Что изменено

- Бюджет `rasterLine` теперь учитывает не только площадь bounding box, но и количество отрезков, проверяемых для каждого пикселя.
- Бюджет `rasterPolygon` учитывает число проходов по рёбрам для заливки и контура. Ранее лимит считал только пиксели, недооценивая реальную вложенную работу.
- Координаты точек проверяются на конечность до растеризации.
- Для линий установлен предел 10 000 точек, для одного полигона — 512 вершин.
- Weighted mesh проверяется до деформации: уникальность ID вершин и полигонов, не более 256 bone influences на вершину, отсутствие повторных ссылок на вершины, наличие всех referenced vertices, конечные значения слоя и допустимая толщина контура.
- Повреждённые ссылки mesh теперь приводят к явной ошибке, а не к молчаливому пропуску полигона.

### Проверки

Добавлены регрессионные тесты на:
- превышение бюджета линией с несколькими сегментами;
- превышение бюджета полигоном с заливкой и контуром;
- превышение лимита вершин полигона;
- polygon reference на отсутствующую вершину.

GitHub Actions для PR #51 завершился успешно (run #47687412432). PR #51 объединён в `main`, merge commit: `b0c24285f14e46afe940d6de657ff981d6c47733`. Post-merge workflow #47687485933 также завершился успешно, включая GitHub Pages deployment.

### Границы результата

Этот бюджет — консервативная оценка количества операций внутренних пиксельных циклов, а не жёсткий wall-clock timeout. Он существенно лучше отражает стоимость геометрии, но не заменяет отдельный контроль времени исполнения процесса. Антиалиасинг, точное совпадение с Canvas и golden-frame parity suite в этом этапе ещё не реализованы.
## Дополнение: сглаживание headless-рендера и общий порядок композиции (PR #52)

В headless software renderer добавлено сглаживание границ на основе знакового расстояния до контура:

- Линии персонажей и path используют дробное покрытие краевого пикселя; геометрический радиус штриха отделён от дополнительного поля bounding box.
- Mesh-полигоны сглаживают границы заливки и обводки, сохраняя полностью покрытые внутренние пиксели.
- Прямоугольники и эллипсы используют signed-distance оценку в координатах объекта с поправкой на масштаб трансформации.
- Процедурные эллипсы персонажей используют 48 сегментов вместо 24; квадратичные кривые — 16 шагов вместо 8; контур волос — 32 сегмента вместо 16.
- Добавлен тест композиции, который проверяет совместное чередование слоя позади персонажа и слоя поверх персонажа по общему z-order.

Добавленные тесты проверяют дробное смешивание краевых пикселей на непрозрачном фоне, непрозрачность внутренних областей, отсутствие лишнего расширения path и порядок отрисовки mesh-персонажа относительно слоёв.

### Точность и ограничения

Это аналитическое coverage-сглаживание шириной примерно в один пиксель, а не supersampling 2x/4x и не полноценный повтор Canvas 2D. Расстояние для эллипсов и контуров под неравномерным масштабом является приближённым. Пиксельная parity-проверка с браузерным Canvas ещё не выполнена; для неё нужна отдельная эталонная сцена и браузерный рендер harness.
