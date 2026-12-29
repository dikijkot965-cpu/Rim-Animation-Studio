# Доступ к MCP-проектам через RIM ID

## Зачем нужен отдельный путь

RIM Messenger и RIM Studio используют разные Supabase-проекты Auth. Поэтому UUID пользователя RIM ID не обязан существовать в локальной таблице `auth.users` проекта Studio. MCP OAuth уже проверяет сессию в RIM Auth и сохраняет владельца проекта как подтверждённый UUID RIM ID.

Старая форма Cloud Sync в браузерной Studio использует email/password локального Supabase Auth проекта Studio. Это отдельная учётная запись с другим UUID. Совпадающий email не объединяет эти идентификаторы и не даёт доступ к MCP-проектам.

## Вход и просмотр результатов

В панели **Аккаунт и AI-подключения** находится отдельный блок **RIM ID · MCP Projects**:

1. Нажмите **Войти через RIM ID**.
2. Завершите вход привычным способом в основном приложении RIM.
3. Подтвердите только разрешение `studio:read`.
4. Studio запросит список проектов через `studio_list_projects`.
5. Нажмите **Открыть в редакторе** у нужного проекта. Studio прочитает его через `studio_read_project`, проверит Zod-схемой текущего формата `.rimanim` и загрузит в редактор.

Этот путь использует тот же OAuth owner UUID, что и MCP, поэтому не создаёт вторую учётную запись и не пытается сопоставлять аккаунты по email.

## Безопасность

- OAuth Authorization Code + PKCE S256.
- В браузере сохраняется только публичный client ID в localStorage.
- Pending state/verifier и короткоживущая сессия хранятся в sessionStorage.
- Callback проверяет state, точный redirect URI и issuer.
- Refresh tokens ротируются сервером; access token отправляется только по HTTPS в Authorization header.
- Веб-клиент разрешает только два read-only инструмента: `studio_list_projects` и `studio_read_project`; имена write/render tools отклоняются до сетевого вызова.
- При выходе refresh token отзывается на сервере через OAuth revocation endpoint; локальная сессия очищается даже при сетевой ошибке.
- Для просмотра проектов запрашивается только `studio:read`; эта UI-функция не получает права на запись или рендеринг.
- MCP по-прежнему проверяет owner и scope на сервере для каждого вызова.

## Старый email/password Cloud Sync

Старая форма email/password остаётся отдельным legacy-путём для прежней прямой синхронизации с Supabase-проектом Studio. Она не является входом в RIM ID и не должна использоваться как способ открыть проекты, созданные под UUID RIM Auth.
