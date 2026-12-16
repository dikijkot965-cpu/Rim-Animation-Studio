# RIM Studio MCP — Security Model

## Trust boundaries

- The local Node MCP server and remote Supabase Edge Function are separate deployments with different tool surfaces.
- The remote endpoint accepts HTTPS requests through the published Cloudflare gateway and authenticates each request independently.
- Supabase service-role credentials remain inside the Edge Function environment. They must never be exposed to the editor, MCP client, project JSON, logs or tool results.
- Project and task access is scoped to the authenticated RIM account owner. Client-supplied owner IDs are not authorization evidence.

## Remote OAuth permissions

The remote endpoint publishes 39 tools. Every published tool has exactly one explicit permission classification in `supabase/functions/studio-mcp/oauth.mjs`:

| Permission | Intended capability |
|---|---|
| `studio:read` | Read project data, revisions, scene and character information, planning and job status |
| `studio:write` | Mutate projects, characters, layers, objects, keyframes, motion clips and production tasks |
| `studio:render` | Enqueue or cancel render jobs |

Unknown tool names fail closed. OAuth-scoped `tools/list` omits unclassified tools; `tools/call` independently checks the required permission before dispatch. Permissions are assigned explicitly, not inferred from a tool-name prefix.

When adding a tool:
1. Add its input schema and implementation to the MCP core.
2. Add exactly one explicit permission classification.
3. Add tests proving the expected scope and denial under other scopes.
4. Verify it appears only in the expected OAuth-filtered tool lists.
5. Update this document and `docs/REMOTE_STUDIO_MCP_RU.md`.

## OAuth credential handling

- Authorization Code flow requires PKCE S256.
- Redirect URIs are checked against the registered client's exact URI list.
- Authorization codes are short-lived and single-use.
- Access and refresh credentials are opaque random values; only SHA-256 hashes are persisted.
- Access credentials expire after one hour. Refresh credentials expire within 30 days and rotate on use.
- Connection revocation is owner-scoped. The OAuth revocation endpoint invalidates matching token credentials.
- Tokens are sent in the HTTPS Authorization header, never in query parameters.
- OAuth credentials and client registrations are stored in service-role-only tables.

## Project integrity and operation limits

- Project names are validated and restricted to safe `.rimanim` names.
- Project reads verify owner, metadata, byte count, SHA-256 and the shared project schema.
- Project writes require optimistic concurrency against the latest SHA-256 revision.
- Immutable revision storage prevents silent overwrite of prior project versions.
- Locked Character DNA cannot be modified by generic project writes.
- Remote MCP requests, responses and project JSON are limited to 5 MiB.
- Tool input validation checks required fields, unknown fields where prohibited, primitive types, enum values, string lengths and patterns, numeric ranges, array bounds and nested item/object schemas before business logic executes.

## Validation commands

```bash
deno check --config supabase/functions/studio-mcp/deno.json supabase/functions/studio-mcp/index.ts
npm run test:studio-mcp
npm run test:oauth
npm run test:mcp-oauth
```

Unit and CI tests do not prove interactive OAuth sign-in or a real external-client session. Those require a RIM Auth account and an external MCP client and must be recorded as separate acceptance checks.

## Cross-project RIM Auth boundary

The consent UI runs in the main RIM Messenger application. Its access token is issued by the RIM Auth project (xxvcsaomkyknudoaixbs), while Studio MCP data and OAuth credential tables live in the Studio project (rmfjdzlybnuxywnqhcaj). The consent decision therefore validates the bearer token against the RIM Auth project's /auth/v1/user endpoint using that project's public publishable key. It must not validate this token with auth.getUser() against the Studio data project: Supabase JWTs are project-bound. The resulting authenticated RIM user UUID becomes the OAuth credential owner ID; the client cannot supply or override it. The public key is not a secret. Studio service credentials remain server-only.

Regression coverage: scripts/test-studio-mcp-oauth.mjs verifies the exact RIM Auth endpoint, bearer header, public key, invalid-token behavior and fail-closed handling of upstream errors.
