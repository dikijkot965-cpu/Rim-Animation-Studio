# RIM Studio — Render Queue API

The deployed Supabase Edge Function is `studio-render`:

`https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-render`

Deployment state: ACTIVE, version 2, `verify_jwt=true`.

## Authentication

Every request requires a valid Supabase user access token:

- `apikey`: publishable/anon key
- `Authorization: Bearer <user access token>`

The function verifies the user through Supabase Auth. It does not accept a service-role key from clients. Owner ID is derived from the verified user, never trusted from the request body. A server-side service-role client is used only inside the Edge Function to access the private queue table.

## Routes

### Enqueue

`POST /enqueue`

Body:

```json
{
  "projectId": "project-1",
  "sceneId": "scene-1",
  "idempotencyKey": "render-attempt-1",
  "payload": {
    "width": 1920,
    "height": 1080,
    "fps": 24,
    "frameCount": 48,
    "inputPrefix": "<user-id>/project-1/scene-1/render-1",
    "outputPrefix": "<user-id>/project-1/scene-1/render-1/output"
  },
  "priority": 0,
  "maxAttempts": 3
}
```

The function overrides `ownerId`, `projectId` and `sceneId` in the worker payload using verified/request-validated values. Both storage prefixes must be inside the authenticated user's project/scene namespace. Dimensions, FPS, frame count, priority, retry count and serialized payload size are bounded. Idempotency keys are prefixed with the authenticated user ID; reusing a key with a different payload returns HTTP 409.

### Get status

`GET /jobs/{job-id}`

Returns the caller-owned job only. Jobs belonging to other users are indistinguishable from missing jobs (404).

### Cancel

`POST /jobs/{job-id}/cancel`

Only queued/leased/running jobs owned by the caller can be cancelled. A repeated cancellation is idempotent. A job that has already reached another terminal state returns 409.

## Client transport

Use `createStudioRenderTransport({ supabaseUrl, anonKey, accessToken })` from `src/storage/studioRenderTransport.mjs`.

The transport validates the JWT role/expiry and storage namespace before making requests. It supports enqueue, status and cancellation. The service-role key must never be shipped to the browser.

## Deployment boundaries

This API creates and manages queue records. It does not itself execute FFmpeg. At least one trusted distributed worker must be started with `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in its server-side environment. Until then, accepted jobs remain queued.
