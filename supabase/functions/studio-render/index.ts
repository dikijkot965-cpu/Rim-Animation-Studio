import { createClient } from "npm:@supabase/supabase-js@2.49.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEGMENT = /^[A-Za-z0-9._-]{1,120}$/;

function corsHeaders(request: Request): HeadersInit {
  const configured = (Deno.env.get("STUDIO_ALLOWED_ORIGINS") ?? "").split(",").map(value => value.trim()).filter(Boolean);
  const origin = request.headers.get("origin") ?? "";
  const allowed = configured.length === 0 || configured.includes(origin);
  return {
    "Access-Control-Allow-Origin": allowed ? (configured.length ? origin : "*") : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function reply(request: Request, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(request), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function validSegment(value: unknown): value is string {
  return typeof value === "string" && value !== "." && SEGMENT.test(value) && !value.includes("..");
}

function validOwnedPrefix(value: unknown, ownerId: string, projectId: string, sceneId: string): value is string {
  if (typeof value !== "string" || value.length > 700 || value.includes("\\") || value.startsWith("/")) return false;
  const parts = value.split("/");
  return parts.length >= 4 && parts.length <= 12
    && parts[0] === ownerId && parts[1] === projectId && parts[2] === sceneId
    && parts.every(part => validSegment(part));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

function safeJob(row: Record<string, unknown>) {
  return {
    id: row.id, project_id: row.project_id, scene_id: row.scene_id, status: row.status,
    priority: row.priority, attempts: row.attempts, max_attempts: row.max_attempts,
    progress: row.progress, result: row.result, error_code: row.error_code,
    error_message: row.error_message, created_at: row.created_at,
    updated_at: row.updated_at, completed_at: row.completed_at,
  };
}

type StorageAdminClient = {
  storage: {
    from(bucket: string): {
      remove(paths: string[]): Promise<{ data: unknown[] | null; error: { name?: string } | null }>;
    };
  };
};

async function cleanupCancelledSourceFrames(admin: StorageAdminClient, row: Record<string, unknown>, ownerId: string) {
  const payload = row.payload as Record<string, unknown> | undefined;
  const frameCount = payload?.frameCount;
  if (!payload || payload.projectId !== row.project_id || payload.sceneId !== row.scene_id
    || !validOwnedPrefix(payload.inputPrefix, ownerId, String(row.project_id), String(row.scene_id))
    || !Number.isInteger(frameCount) || (frameCount as number) < 1 || (frameCount as number) > 10800) {
    return { complete: false, deleted: 0 };
  }
  let deleted = 0;
  for (let offset = 1; offset <= (frameCount as number); offset += 1000) {
    const end = Math.min(frameCount as number, offset + 999);
    const paths = Array.from({ length: end - offset + 1 }, (_, index) =>
      String(payload.inputPrefix) + "/frame-" + String(offset + index).padStart(6, "0") + ".png");
    const { data, error } = await admin.storage.from("rim-render-artifacts").remove(paths);
    if (error) {
      console.warn("studio-render source-frame cleanup deferred", error.name ?? "storage_error");
      return { complete: false, deleted };
    }
    deleted += Array.isArray(data) ? data.length : paths.length;
  }
  return { complete: true, deleted };
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
  if (!["GET", "POST"].includes(request.method)) return reply(request, 405, { error: "method_not_allowed" });
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    return reply(request, 503, { error: "studio_render_not_configured" });
  }

  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer\s+\S+$/i.test(authorization)) return reply(request, 401, { error: "authentication_required" });

  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data: userData, error: authError } = await userClient.auth.getUser();
  const user = userData?.user;
  if (authError || !user?.id || !UUID.test(user.id)) return reply(request, 401, { error: "invalid_session" });

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const url = new URL(request.url);
  const prefix = "/functions/v1/studio-render";
  const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) || "/" : url.pathname;
  const fields = "id,project_id,scene_id,status,priority,attempts,max_attempts,progress,result,error_code,error_message,created_at,updated_at,completed_at";

  if (request.method === "POST" && route === "/enqueue") {
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return reply(request, 400, { error: "invalid_json_object" });
      body = parsed as Record<string, unknown>;
    } catch { return reply(request, 400, { error: "invalid_json" }); }

    const projectId = body.projectId;
    const sceneId = body.sceneId;
    const idempotencyKey = body.idempotencyKey;
    const sourcePayload = body.payload;
    if (!validSegment(projectId) || !validSegment(sceneId)
      || typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(idempotencyKey)
      || !sourcePayload || typeof sourcePayload !== "object" || Array.isArray(sourcePayload)) {
      return reply(request, 400, { error: "invalid_render_request" });
    }

    const payload: Record<string, unknown> = { ...(sourcePayload as Record<string, unknown>), ownerId: user.id, projectId, sceneId };
    if (!validOwnedPrefix(payload.inputPrefix, user.id, projectId, sceneId)
      || !validOwnedPrefix(payload.outputPrefix, user.id, projectId, sceneId)
      || payload.inputPrefix === payload.outputPrefix) {
      return reply(request, 400, { error: "render_paths_must_be_inside_user_project_namespace" });
    }

    const width = payload.width, height = payload.height, fps = payload.fps, frameCount = payload.frameCount;
    if (!Number.isInteger(width) || (width as number) < 2 || (width as number) > 3840 || (width as number) % 2 !== 0
      || !Number.isInteger(height) || (height as number) < 2 || (height as number) > 2160 || (height as number) % 2 !== 0
      || !Number.isInteger(fps) || (fps as number) < 1 || (fps as number) > 60
      || !Number.isInteger(frameCount) || (frameCount as number) < 1 || (frameCount as number) > 10800) {
      return reply(request, 400, { error: "invalid_render_profile" });
    }

    const serialized = JSON.stringify(payload);
    if (new TextEncoder().encode(serialized).byteLength > 64000) return reply(request, 413, { error: "render_payload_too_large" });
    const priority = body.priority ?? 0;
    const maxAttempts = body.maxAttempts ?? 3;
    if (!Number.isInteger(priority) || (priority as number) < -1000 || (priority as number) > 1000
      || !Number.isInteger(maxAttempts) || (maxAttempts as number) < 1 || (maxAttempts as number) > 20) {
      return reply(request, 400, { error: "invalid_queue_options" });
    }

    const scopedKey = user.id + ":" + idempotencyKey;
    const insert = await admin.from("rim_render_jobs").insert({
      project_id: projectId, scene_id: sceneId, idempotency_key: scopedKey,
      payload, priority, max_attempts: maxAttempts,
    }).select(fields).single();

    if (!insert.error && insert.data) return reply(request, 202, { job: safeJob(insert.data), idempotent: false });
    if (insert.error?.code !== "23505") {
      console.error("studio-render enqueue failed", insert.error.code ?? "unknown");
      return reply(request, 500, { error: "render_enqueue_failed" });
    }

    const existing = await admin.from("rim_render_jobs").select(fields + ",payload")
      .eq("idempotency_key", scopedKey).maybeSingle();
    if (existing.error || !existing.data) return reply(request, 500, { error: "render_idempotency_lookup_failed" });
    const existingRow = existing.data as unknown as Record<string, unknown>;
    if (stableJson(existingRow.payload) !== stableJson(payload)
      || existingRow.project_id !== projectId || existingRow.scene_id !== sceneId) {
      return reply(request, 409, { error: "idempotency_key_payload_conflict" });
    }
    return reply(request, 200, { job: safeJob(existingRow), idempotent: true });
  }

  const jobMatch = route.match(/^\/jobs\/([0-9a-f-]{36})(?:\/(cancel))?$/i);
  const jobId = jobMatch?.[1];
  const action = jobMatch?.[2];
  if (jobId && UUID.test(jobId)) {
    if (request.method === "GET" && !action) {
      const result = await admin.from("rim_render_jobs").select(fields)
        .eq("id", jobId).eq("payload->>ownerId", user.id).maybeSingle();
      if (result.error) return reply(request, 500, { error: "render_status_lookup_failed" });
      if (!result.data) return reply(request, 404, { error: "render_job_not_found" });
      return reply(request, 200, { job: safeJob(result.data) });
    }
    if (request.method === "POST" && action === "cancel") {
      const cancelled = await admin.from("rim_render_jobs").update({
        status: "cancelled", completed_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        lease_token: null, lease_expires_at: null, worker_id: null,
      }).eq("id", jobId).eq("payload->>ownerId", user.id)
        .in("status", ["queued", "leased", "running"]).select(fields + ",payload").maybeSingle();
      if (cancelled.error) return reply(request, 500, { error: "render_cancel_failed" });
      let target = cancelled.data as unknown as Record<string, unknown> | null;
      let idempotent = false;
      if (!target) {
        const current = await admin.from("rim_render_jobs").select(fields + ",payload")
          .eq("id", jobId).eq("payload->>ownerId", user.id).maybeSingle();
        if (current.error) return reply(request, 500, { error: "render_cancel_lookup_failed" });
        if (!current.data) return reply(request, 404, { error: "render_job_not_found" });
        const currentRow = current.data as unknown as Record<string, unknown>;
        if (currentRow.status !== "cancelled") return reply(request, 409, { error: "render_job_already_terminal", job: safeJob(currentRow) });
        target = currentRow;
        idempotent = true;
      }
      const cleanup = await cleanupCancelledSourceFrames(admin, target, user.id);
      if (cleanup.complete) {
        const marker = await admin.from("rim_render_jobs").update({ source_frames_cleaned_at: new Date().toISOString() })
          .eq("id", jobId).eq("payload->>ownerId", user.id).eq("status", "cancelled").is("source_frames_cleaned_at", null);
        if (marker.error) {
          console.warn("studio-render cleanup marker deferred", marker.error.code ?? "database_error");
          cleanup.complete = false;
        }
      }
      return reply(request, 200, { job: safeJob(target), idempotent, sourceFramesCleanup: cleanup.complete ? "complete" : "deferred" });
    }
  }

  return reply(request, 404, { error: "route_not_found" });
});
