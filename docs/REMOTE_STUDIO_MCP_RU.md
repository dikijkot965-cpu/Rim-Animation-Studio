# RIM Studio Remote MCP — OAuth 2.1 / Supabase Edge Function

## Production endpoint

Use this public endpoint for external MCP clients:

`https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp`

The Cloudflare Worker is the public HTTPS gateway. It forwards the MCP and OAuth routes to the Supabase Edge Function:

`https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp`

Transport is stateless MCP over HTTP POST / JSON-RPC 2.0, protocol version `2025-03-26`. The Edge Function handles `initialize`, `ping`, `tools/list` and `tools/call`; it does not create long-lived MCP sessions or expose SSE streaming.

## Authentication

The supported external-client flow is OAuth 2.1 Authorization Code with mandatory PKCE S256:

1. The MCP client discovers Protected Resource Metadata and Authorization Server Metadata through the public Cloudflare endpoint.
2. The client registers through Dynamic Client Registration.
3. The authorization page hands the request to the existing RIM application at `https://dikijkot965-cpu.github.io/Rim/`.
4. The user authenticates using the methods already available in RIM Auth.
5. RIM displays a separate consent dialog. The user can approve only selected scopes or deny the request.
6. RIM sends the authenticated session access token only in the HTTPS `Authorization` header to the fixed MCP decision endpoint. It is not placed in a URL or sent to the MCP client.
7. The Edge Function issues a short-lived, single-use authorization code bound to client ID, exact registered redirect URI and PKCE challenge. The MCP client exchanges it for OAuth tokens.

Access tokens expire after one hour. Refresh tokens have a maximum 30-day lifetime and are rotated on use. Authorization codes, access tokens and refresh tokens are stored as SHA-256 hashes. Connections can be listed and revoked from the RIM Studio Cloud Sync panel.

### Edge Function gateway verification

The deployed `studio-mcp` function intentionally uses `verify_jwt=false` at the Supabase gateway because it accepts multiple credential types and performs authentication inside the function:

- RIM Auth access tokens, verified through Supabase Auth;
- OAuth access tokens, checked against their stored hash, owner, expiry and revocation state;
- legacy personal `rim_mcp_` tokens, checked against their stored hash and revocation state.

This is not anonymous access. MCP calls without a valid supported credential are rejected. Do not change `verify_jwt` to true without redesigning the OAuth and personal-token routes.

## Authorization scopes

The maintained security boundary and tool-classification rules are documented in [`docs/MCP_SECURITY_MODEL.md`](./MCP_SECURITY_MODEL.md).

OAuth permissions are separate and enforced for each tool call:

| Scope | Access |
|---|---|
| `studio:read` | List/read projects, scenes and Character DNA; inspect revisions, export preflight and render-job status |
| `studio:write` | Create or modify projects, Character DNA, scene instances, layers, drawing objects and keyframes |
| `studio:render` | Enqueue or cancel render jobs |

The server filters `tools/list` to the scopes granted to the client and checks the required scope again for every `tools/call`. A read-only `studio_capabilities` tool returns the current tool inventory and registry fingerprint. `initialize.serverInfo.version` is also fingerprinted from the exact names, descriptions and schemas, so a client can detect contract changes after reconnecting. The transport is stateless and does not send server-initiated list-change notifications; clients must reconnect or refresh their MCP connection to reload a changed registry. Scope registration is generated from the same `MCP_TOOLS` registry that serves `tools/list`: read and render operations are explicitly allowlisted, and new registered operations default to `studio:write`. CI checks one-to-one registry coverage, duplicate names and fail-closed behavior for unknown tools. Unclassified and unknown tool names are denied and omitted from OAuth-scoped tool listings (fail closed). The user cannot grant a scope that the client did not request.

## Remote tool surface

The Supabase Edge Function currently publishes 98 tools in source (verify the deployed registry fingerprint before assuming production has the same revision). The OAuth scope registry is derived from this list, so new tools are surfaced without maintaining a second tool-name list:

- Registry discovery and fingerprint (`studio_capabilities`).
- Project list, cloud starter-project creation, read, write, revision list and revision restore.
- Scene and Character DNA read.
- Video-export preflight.
- Character DNA create/update and explicit lock/unlock.
- Full Character DNA rig readback, including named parent/child hierarchy, depth and chain path, joint limits, attachment ratios, and computed rest/default world-space bone segments, and optional exact-frame instance world-space pose and endpoints. Character timeline readback returns complete transform/pose tracks, animation layers and secondary-motion settings; range readback returns up to eight rendered PNG frames per call.
- Character instance add/remove.
- Character pose and transform keyframes; named per-character pose libraries with save, delete, apply and shortest-path blend.
- Deterministic Catmull–Rom path animation, cinematic wide/medium/close/insert shot framing for up to eight characters, and bounded pan/tilt/dolly/roll/orbit camera moves.
- Layer create/update.
- Drawing object create/update/delete, inclusive frame exposure bounds and object keyframes.
- Atomic batch vector creation (`studio_batch_create_drawing_objects`, up to 128 objects), batch style/geometry/exposure updates (`studio_batch_update_drawing_objects`, up to 128 objects), and batch object transform keys (`studio_batch_upsert_object_keyframes`, up to 256 keys). Each batch validates fully before committing one immutable project revision; duplicate IDs/frames and invalid members reject the whole operation.
- Camera keyframes and atomic camera-keyframe batches (`studio_batch_upsert_camera_keyframes`, up to 256 keys).
- Compact project summary and deterministic AI Director production planning.
- Proposal-only QC repair planning from a bounded report; no automatic scene mutation.
- Motion Library list, validated save, apply-to-character-instance and delete operations with optimistic revision checks.
- Character Mesh API: `studio_read_character_mesh` returns the complete weighted mesh, bone catalog, topology counts and revisions; `studio_update_character_mesh` replaces only mesh data with project-SHA and Character DNA revision checks, lock enforcement and schema/resource validation.
- Durable cloud production tasks: create, status, ordered stage start/completion/failure and cancellation, all owner-scoped with compare-and-swap revisions.
- Direct cloud-scene MP4 render enqueue.
- PNG-frame render enqueue, render-job status and cancellation.

The local Node.js MCP server currently defines 87 tools in source; 71 are shared with the cloud endpoint. Its 12 local-only tools are `studio_create_scene_from_plan`, `studio_render_scene_svg`, `studio_render_scene_to_mp4`, `render_job_download`, `render_queue_list`, `render_job_status`, `render_job_retry`, `render_job_cancel`, `render_worker_health`, `distributed_render_enqueue`, `distributed_render_status` and `distributed_render_cancel`. These depend on the local filesystem or local worker administration and are intentionally not mirrored by the stateless Edge Function. The cloud render-job equivalents are `studio_get_render_job`, `studio_cancel_render_job` and `studio_enqueue_render`; these use account-scoped Supabase queue records rather than the local queue. The cloud endpoint has six cloud-specific tools: `studio_create_starter_project`, `studio_validate_video_export`, `studio_enqueue_scene_render`, `studio_enqueue_render`, `studio_get_render_job` and `studio_cancel_render_job`. Remote project operations use owner-scoped Supabase storage and immutable revisions, remote production tasks use a private Supabase table with compare-and-swap transitions, and remote render jobs use the distributed queue. Do not treat machine-local filesystem tools as cloud capabilities.

## Ownership, data integrity and secrets

- The Edge Function uses a server-side Supabase service credential internally for privileged persistence. It is never returned to the browser or MCP client.
- OAuth credential tables deliberately have RLS enabled without end-user policies: privileges are revoked from `public`, `anon` and `authenticated`, and granted only to `service_role`. The corresponding Supabase "RLS enabled, no policy" informational lint findings are expected for these service-only tables.
- Project operations explicitly filter database records by the authenticated owner's user ID. Storage object paths are namespaced by that user ID and project name.
- Durable production tasks are stored in `rim_studio_mcp_tasks`: RLS is enabled, privileges are revoked from `public`, `anon` and `authenticated`, and only `service_role` receives table access. The Edge Function filters every task read/write by authenticated `owner_id`; state transitions use an expected-revision compare-and-swap update.
- Project JSON is validated against the shared `projectSchema.mjs` Zod schema before writes and after reads.
- Every downloaded object is checked against its recorded byte count and SHA-256.
- Project writes use `rim_commit_project_revision_for_owner` with expected-revision compare-and-swap; stale writes are rejected rather than silently overwriting newer work.
- Locked Character DNA cannot be modified through generic project writes. Animation keyframes remain editable while DNA is locked.
- Project JSON and MCP request/response bodies are limited to 5 MiB by the remote Edge Function.
- Content-addressed revision paths use `<user-id>/<project-name>/<sha256>`.
- The MCP service does not access RIM Messenger message contents, E2E keys or decrypted conversations.

The Cloudflare gateway and Edge Function use `Cache-Control: no-store`. The authorization page is served as UTF-8 HTML. Browser Origins are checked against the configured allowlist; non-browser MCP clients may connect without an Origin header.

## Discovery routes

The MCP client discovers these automatically; do not enter them as the server URL:

- Protected Resource Metadata: `https://rim-studio-mcp-oauth.dikijkot965.workers.dev/.well-known/oauth-protected-resource/mcp`
- Authorization Server Metadata: `https://rim-studio-mcp-oauth.dikijkot965.workers.dev/.well-known/oauth-authorization-server/mcp`
- Authorization: `https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/authorize`
- Token: `https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/token`
- Dynamic Client Registration: `https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/register`
- Revocation: `https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp/oauth/revoke`

## Automatic deployment and client refresh

The MCP verification workflow watches all Studio source modules (`src/**`), the local MCP runtime, and the remote Edge Function. After tests pass it synchronizes the shared runtime files into the Edge Function bundle and deploys `studio-mcp` to project `rmfjdzlybnuxywnqhcaj`.

GitHub Actions requires the repository secret `SUPABASE_ACCESS_TOKEN`. Configure it once:

1. In Supabase, open **Account → Access Tokens** and create a token with the minimum permissions needed to deploy Edge Functions to this project.
2. In GitHub, open this repository's **Settings → Secrets and variables → Actions → New repository secret**.
3. Set the name to `SUPABASE_ACCESS_TOKEN` and paste the token as its value.
4. Save it as a secret. Never commit it or paste it into source files or chat.

If the secret is missing, the deployment job now fails explicitly instead of reporting a green verification while silently skipping publication.

The remote transport is stateless HTTP and does not push `notifications/tools/list_changed`. After a successful deployment, reconnect or refresh the MCP server in the client so it requests `initialize` and `tools/list` again. The server version and `tools/list` metadata include a deterministic registry fingerprint; `studio_capabilities` reports the live inventory. If the client was authorized without `studio:write`, reauthorize it with that scope to see mutation tools.

## Validation

Run from the repository root:

```bash
deno check --config supabase/functions/studio-mcp/deno.json supabase/functions/studio-mcp/index.ts
npm run test:studio-mcp
npm run test:oauth
npm run test:mcp-oauth
npm run test:all
```

The automated suite covers the MCP core, project ownership and revision contracts, OAuth helpers and consent-page generation, the RIM Auth handoff bridge, Cloudflare gateway behavior, and browser/headless rendering parity. A complete live OAuth sign-in still requires an interactive RIM Auth account and an external MCP client; do not infer that live account-level sign-in has passed from unit tests or a successful build.


## Авторинг Animation Layers, Bézier, IK и Foot Plant

Локальный Node MCP и удалённый Supabase MCP предоставляют одинаковые контракты:

- `studio_upsert_animation_layer` — создать или заменить упорядоченный слой `override`/`additive` с независимыми transform/pose keyframes. Замена существующего ID требует `replaceExisting=true`.
- `studio_set_bezier_curve` — назначить `cubic-bezier(x1,y1,x2,y2)` базовому transform/pose-треку или треку слоя. X ограничен [0,1], Y — [-10,10].
- `studio_set_secondary_motion` — заменить набор детерминированных `breathing`, `idle`, `overlap` настроек с ограниченными amplitude/frequency и опциональными bone IDs.
- `studio_solve_character_ik` — решить двухзвенную цепь и сохранить pose keyframe с `reachable`, `actualEnd` и `error`.
- `studio_solve_foot_plant` — решить двухзвенную цепь и выровнять дочернюю кость стопы горизонтально на заданной мировой координате; ответ включает фактическую конечную точку и ошибку.

Все операции записи требуют `expectedSha256`, проходят project-schema validation и создают восстанавливаемую ревизию. `studio_read_character_timeline` возвращает базовые треки, animation layers и secondary-motion настройки. `studio_capabilities` сообщает фактическую доступность этих инструментов.


IK coordinate contract: `rootPosition` and `target` are expressed in the character-local rig coordinate system. The editor converts scene-space target inputs through the inverse character transform (translation, rotation and scale) before solving. Foot Plant keeps the foot horizontal in scene space by compensating for the character's current rotation.


## Character rig inspection contract

Both local and remote MCP registries expose `studio_read_character_rig`. The response contains a flat bone catalogue for efficient lookup and a nested `hierarchy` tree for traversal. Each bone includes its parent name, child names and IDs, depth, root-to-bone name path, joint limits, attachment ratio, and two computed world-space transforms:

- `restWorld`: skeleton rest geometry with local pose rotations set to zero.
- `defaultWorld`: skeleton geometry using each bone's authored default rotation.

Coordinates use +X right, +Y down and clockwise-positive degrees. A DNA-only call returns the rest/default rig without inventing an instance. To read a live character in one response, also pass `sceneId`, `instanceId`, and optional one-based `frame` (defaults to frame 1). The response then includes `currentPose`, the interpolated instance transform, per-bone `currentWorld` endpoints and lengths, plus `worldSpace.currentBones`, `restBones`, and `defaultBones` after instance translation, rotation and scale. The instance must reference the requested Character DNA; partial scene/instance arguments and out-of-range frames are rejected. `studio_evaluate_character_pose` remains the focused pose-only readback, while `studio_read_character_timeline` returns the source tracks. Rig inspection is read-only and does not increment the Character DNA revision.

### Camera move authoring

The remote `studio_camera_move` tool exposes pan, tilt, dolly, roll and 2D orbit camera moves. Orbit requires an explicit scene-space focus point. All operations write two deterministic camera keys, evaluate the start camera state from its existing track, preserve keys outside the target interval, and use optimistic project revision checks. Collision replacement is opt-in.
