# Remote Studio MCP — Supabase Edge Function

## Endpoint

After deployment, the authenticated MCP endpoint is:

\`https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp\`

Transport: stateless MCP over HTTP POST / JSON-RPC 2.0. The endpoint supports \`initialize\`, \`ping\`, \`tools/list\`, and \`tools/call\`. It does not expose server-sent event streams or long-lived sessions.

## Authentication and isolation

- Supabase Edge Function gateway JWT verification is enabled (\`verify_jwt=true\`).
- Every request must carry a valid Supabase Auth access token in \`Authorization: Bearer …\`.
- The function creates a user-scoped Supabase client using the publishable/anon key and forwards the caller JWT.
- Project heads, revisions and Storage objects are accessed under the existing RLS policies and the authenticated user's own namespace.
- The function does **not** use or expose the service-role key.
- It does not access RIM Messenger messages, E2E keys or decrypted messenger content.
- Browser Origins are denied unless explicitly listed in the \`STUDIO_MCP_ALLOWED_ORIGINS\` Edge Function secret. Non-browser MCP clients can connect without an Origin header.

## Remote tool scope

The production remote endpoint exposes 26 tools, including:

- Project list/read/write and immutable revision list/restore.
- Read-only video-export preflight (`studio_validate_video_export`) for resolution/FPS/duration, visible content, animation tracks, Character DNA references and export blockers.
- Direct server-side scene rendering (`studio_enqueue_scene_render`): the trusted worker rasterizes the immutable cloud `.rimanim` snapshot and encodes MP4; no browser frame upload is required.
- Scene and Character DNA read.
- Character DNA create/update and explicit lock/unlock.
- Add/remove character instances in scenes.
- Character pose and transform keyframes.

The full Node MCP server remains the larger local/hosted implementation with additional rendering, motion-library and durable-task tools. The remote Edge Function deliberately starts with project and character operations that can run statelessly against the existing Supabase project-sync schema.

## Payload and integrity limits

- Remote MCP request body and project JSON are capped at 5 MiB to stay within the Edge Function request/response budget.
- The underlying private \`rim-projects\` bucket and revision table retain their existing 64 MiB object limit.
- Every write validates the shared \`projectSchema.mjs\` Zod schema.
- SHA-256 is calculated server-side; downloaded objects are checked against both stored byte count and hash.
- Writes use \`rim_commit_project_revision\` with expected-revision compare-and-swap.
- Locked Character DNA cannot be changed through generic project writes. Pose/transform animation remains allowed while DNA is locked.
- The function uses immutable content-addressed paths: \`<user-id>/<project-name>/<sha256>\`.

## Connecting an external MCP client

1. Sign in or create an account through Studio's Cloud Sync panel.
2. In Cloud Sync, click **«Скопировать MCP-конфигурацию»**. The copied JSON contains the endpoint, public anon/publishable key and current access token; the refresh token is never copied.
3. Paste the configuration into a trusted MCP client. Treat the access token as a password; never commit it or paste it into public chats.
4. Access tokens expire. Refresh or re-authenticate in Studio, then click the copy button again to replace the expired client credential.

A live authenticated smoke test still requires a real Supabase Auth user. The project currently has no Auth users, so deployment and unauthenticated gateway behavior can be checked, but successful user-scoped project operations must be verified after the first account is created.

## Local validation

The Node test suite runs \`npm run test:studio-mcp\` and checks:
- shared project schema parity;
- MCP initialize and tool discovery;
- user-scoped project listing;
- immutable upload, SHA-256 verification and revision CAS;
- Character DNA creation/update/locking;
- character instance placement/removal;
- pose/transform animation while DNA is locked;
- rejection of stale writes and unsafe project names.

Deno type-check:

\`\`\`bash
deno check --config supabase/functions/studio-mcp/deno.json supabase/functions/studio-mcp/index.ts
\`\`\`
