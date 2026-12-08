# RIM Studio — подключение Grok через персональный MCP

## Что пользователь получает

RIM Studio использует один Supabase Auth аккаунт для облачного хранения и внешнего AI-доступа. MCP endpoint принимает только действующий пользовательский access token. Вызовы выполняются от имени этого пользователя через Supabase Auth; RLS ограничивает доступ его собственными проектами.

**Endpoint**

`https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp`

Транспорт: stateless MCP over HTTP, JSON-RPC 2.0. Endpoint не является публичным анонимным инструментом: каждый запрос требует `apikey` и пользовательский `Authorization: Bearer <access-token>`.

## Регистрация в Studio

1. Откройте RIM Studio.
2. Нажмите **«Аккаунт · AI»** в правой части верхней панели.
3. Откройте вкладку **«Регистрация»**.
4. Введите email и пароль и нажмите **«Создать аккаунт»**.
5. Если включено подтверждение email, подтвердите адрес по письму и вернитесь во вкладку **«Вход»**.
6. Войдите. Сессия сохраняется в локальном хранилище браузера и автоматически обновляется через refresh token.
7. В блоке **«Подключить Grok через MCP»** нажмите **«Скопировать конфигурацию MCP»**.

URL проекта и publishable key уже встроены в сборку Studio. Пользователю не нужно создавать или вводить отдельный Supabase проект.

## Grok CLI

Вставьте скопированную конфигурацию в совместимый MCP config Grok либо используйте команду, заменив `<ACCESS_TOKEN>` на текущий access token из конфигурации:

```bash
grok mcp add --transport http rim-studio https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp --header "apikey: sb_publishable_SedZKtuQpklpAAYanh_1HA_HN-JgVQc" --header "Authorization: Bearer <ACCESS_TOKEN>"
```

## Grok app / Remote MCP connector

В Grok откройте [grok.com/connectors](https://grok.com/connectors) → **New Connector** → **Custom**:

- Server URL: endpoint выше.
- Authentication: Bearer token — текущий Supabase access token.
- Дополнительный HTTP header: `apikey` со значением publishable key выше.

Сохраните подключение. Grok поддерживает Streamable HTTP и статические Bearer/custom headers для пользовательских MCP-коннекторов.

После подключения попросите Grok вызвать `studio_list_projects`. Это проверяет реальную авторизацию и список проектов текущего аккаунта.

## Доступные remote tools

Текущий Supabase Edge MCP публикует 21 инструмент для чтения/записи проектов и работы с Character DNA, слоями, векторными объектами, трансформациями объектов и ключевыми кадрами камеры. Для полного изменения документа доступен `studio_write_project`; для точечных изменений доступны `studio_create_layer`, `studio_create_drawing_object`, `studio_update_drawing_object`, `studio_delete_drawing_object`, `studio_update_layer`, `studio_upsert_object_keyframe` и `studio_upsert_camera_keyframe`. Главный инструмент полного изменения документа — `studio_write_project`: он валидирует .rimanim и использует optimistic concurrency; существующий проект нельзя перезаписать без актуального SHA-256. Остальные инструменты позволяют читать сцены и персонажей, создавать/обновлять Character DNA, управлять блокировкой и ключевыми кадрами персонажей.

Полный Node.js MCP в `services/mcp-server/server.mjs` имеет более широкий набор локальных инструментов, включая операции с векторными объектами, motion clips, durable tasks и рендеринг. Он **не должен считаться удалённым аккаунтным MCP** до отдельного развёртывания с проверкой JWT и привязкой всех операций к `auth.uid()`. Нельзя подключать к Grok текущий локальный MCP через общий статический административный токен.

## Срок действия и безопасность

- Access token ограничен сроком действия (обычно около часа); Studio обновляет сессию автоматически, но Grok CLI с уже скопированным статическим заголовком не получает новый токен автоматически. После истечения нужно обновить конфигурацию Grok.
- Не отправляйте скопированную конфигурацию в публичные чаты, GitHub или сторонние сайты: она содержит bearer credential.
- Не используйте service-role key. Он не нужен клиенту и никогда не должен попадать в браузер или Grok.
- RLS и проверка владельца проекта остаются обязательными для каждой операции.
- Выход из Studio очищает локальную сессию и отзывает refresh session; уже выданный JWT может оставаться валидным до истечения срока действия.

## Production rendering — отдельная граница

Удалённый Edge MCP пока не выполняет Node.js/FFmpeg внутри себя. Распределённая очередь Supabase и Render Worker существуют отдельно. Сквозной удалённый цикл Grok → проект → PNG frames → очередь → FFmpeg → MP4 нельзя объявлять завершённым, пока не развёрнут постоянно доступный Node renderer/worker и не пройден тест реального MP4 по пользовательскому JWT. Текущий GitHub Actions worker — временный запуск, а не постоянно работающий сервис.

## Проверки

- Edge Function `studio-mcp`: ACTIVE; JWT gateway verification включён.
- Authenticated request: требуется пользовательский JWT, проверяемый через Supabase Auth.
- Project access: выполняется через user-scoped Supabase client и RLS.
- Изоляция: запросы не могут указать другого владельца и получить чужие project heads/revisions.
- Реальный тест Grok требует зарегистрировать пользователя и выполнить первый вход.
