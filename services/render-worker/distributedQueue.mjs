import { randomUUID } from 'node:crypto';

export class SupabaseRenderQueue {
  constructor({ url, serviceRoleKey, workerId = 'rim-worker-' + randomUUID(), fetchImpl = fetch, leaseSeconds = 90 }) {
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) throw new TypeError('Supabase URL must use HTTPS');
    if (typeof serviceRoleKey !== 'string' || serviceRoleKey.length < 32) throw new TypeError('Supabase service role key is required');
    if (typeof workerId !== 'string' || workerId.length < 3 || workerId.length > 120) throw new TypeError('Invalid worker ID');
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 600) throw new TypeError('leaseSeconds must be 15..600');
    this.url = url.replace(/\/$/, '');
    this.key = serviceRoleKey;
    this.workerId = workerId;
    this.fetch = fetchImpl;
    this.leaseSeconds = leaseSeconds;
  }
  async rpc(name, body) {
    const response = await this.fetch(this.url + '/rest/v1/rpc/' + name, {
      method: 'POST', headers: { apikey: this.key, authorization: 'Bearer ' + this.key, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Queue RPC ' + name + ' failed with HTTP ' + response.status);
    return response.json().catch(() => null);
  }
  async claim() {
    const result = await this.rpc('rim_claim_render_job', { p_worker_id: this.workerId, p_lease_seconds: this.leaseSeconds });
    const job = Array.isArray(result) ? result[0] : result;
    return job ?? null;
  }
  async tableRequest(path, init = {}) {
    const response = await this.fetch(this.url + '/rest/v1/' + path, { ...init, headers: { apikey: this.key, authorization: 'Bearer ' + this.key, 'content-type': 'application/json', ...(init.headers ?? {}) }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Queue table request failed with HTTP ' + response.status + ': ' + (await response.text().catch(() => '')).slice(0, 300));
    return response.json().catch(() => null);
  }
  async enqueue({ projectId, sceneId, idempotencyKey, payload, priority = 0, maxAttempts = 3 }) {
    const validSegment = value => typeof value === 'string' && value !== '.' && /^[A-Za-z0-9._-]{1,120}$/.test(value) && !value.includes('..');
    if (!validSegment(projectId) || !validSegment(sceneId)) throw new TypeError('Invalid project or scene ID');
    if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(idempotencyKey)) throw new TypeError('Invalid idempotency key');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Buffer.byteLength(JSON.stringify(payload)) > 64000) throw new TypeError('Render payload must be a bounded JSON object');
    if (!Number.isInteger(priority) || priority < -1000 || priority > 1000 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new TypeError('Invalid queue priority or retry limit');
    let rows = null;
    try { rows = await this.tableRequest('rim_render_jobs?select=id,status,created_at', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ project_id: projectId, scene_id: sceneId, idempotency_key: idempotencyKey, payload, priority, max_attempts: maxAttempts }) }); }
    catch (error) { if (!/409|23505|duplicate|unique/i.test(error.message)) throw error; }
    if (Array.isArray(rows) && rows[0]) return rows[0];
    const existing = await this.tableRequest('rim_render_jobs?select=id,status,created_at,project_id,scene_id,payload&idempotency_key=eq.' + encodeURIComponent(idempotencyKey) + '&limit=1');
    if (Array.isArray(existing) && existing[0]) {
      const row = existing[0];
      if (row.project_id !== projectId || row.scene_id !== sceneId || JSON.stringify(row.payload) !== JSON.stringify(payload)) throw new Error('Idempotency key was reused with a different render payload');
      return { ...row, idempotent: true };
    }
    throw new Error('Render job enqueue returned no row');
  }
  async get(jobId, ownerId) {
    if (typeof jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) throw new TypeError('Invalid distributed render job ID');
    if (ownerId !== undefined && (typeof ownerId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ownerId))) throw new TypeError('Invalid render owner ID');
    const ownerFilter = ownerId ? '&payload->>ownerId=eq.' + encodeURIComponent(ownerId) : '';
    const rows = await this.tableRequest('rim_render_jobs?select=id,project_id,scene_id,payload,status,priority,attempts,max_attempts,worker_id,lease_expires_at,progress,result,error_code,error_message,created_at,updated_at,completed_at&id=eq.' + encodeURIComponent(jobId) + ownerFilter + '&limit=1');
    if (!Array.isArray(rows) || !rows[0]) throw new Error('Distributed render job not found');
    return rows[0];
  }
  async cancel(jobId, ownerId) {
    if (typeof jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) throw new TypeError('Invalid distributed render job ID');
    if (ownerId !== undefined && (typeof ownerId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ownerId))) throw new TypeError('Invalid render owner ID');
    const ownerFilter = ownerId ? '&payload->>ownerId=eq.' + encodeURIComponent(ownerId) : '';
    const rows = await this.tableRequest('rim_render_jobs?id=eq.' + encodeURIComponent(jobId) + '&status=in.(queued,leased,running)' + ownerFilter, { method: 'PATCH', headers: { prefer: 'return=representation' }, body: JSON.stringify({ status: 'cancelled', updated_at: new Date().toISOString(), completed_at: new Date().toISOString(), lease_token: null, lease_expires_at: null }) });
    if (Array.isArray(rows) && rows[0]) return rows[0];
    return this.get(jobId, ownerId);
  }
  async listPendingSourceFrameCleanup({ limit = 50 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError('cleanup limit must be 1..200');
    return this.tableRequest('rim_render_jobs?select=id,project_id,scene_id,status,payload,completed_at&status=in.(succeeded,failed,cancelled)&source_frames_cleaned_at=is.null&order=completed_at.asc&limit=' + limit);
  }
  async markSourceFramesCleaned(jobId) {
    if (typeof jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) throw new TypeError('Invalid distributed render job ID');
    const rows = await this.tableRequest('rim_render_jobs?id=eq.' + encodeURIComponent(jobId) + '&status=in.(succeeded,failed,cancelled)&source_frames_cleaned_at=is.null', {
      method: 'PATCH',
      headers: { prefer: 'return=representation' },
      body: JSON.stringify({ source_frames_cleaned_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
    });
    if (Array.isArray(rows) && rows.length === 1) return true;
    const current = await this.tableRequest('rim_render_jobs?select=source_frames_cleaned_at&id=eq.' + encodeURIComponent(jobId) + '&status=in.(succeeded,failed,cancelled)&limit=1');
    return Array.isArray(current) && Boolean(current[0]?.source_frames_cleaned_at);
  }
  async heartbeat(job, progress) {
    const accepted = await this.rpc('rim_heartbeat_render_job', { p_job_id: job.id, p_lease_token: job.lease_token, p_progress: progress ?? null, p_lease_seconds: this.leaseSeconds });
    if (accepted !== true) throw new Error('Render worker lease was lost; stop processing this job');
    return true;
  }
  async finish(job, result) {
    return this.rpc('rim_finish_render_job', { p_job_id: job.id, p_lease_token: job.lease_token, p_result: result });
  }
  async fail(job, error) {
    return this.rpc('rim_fail_render_job', { p_job_id: job.id, p_lease_token: job.lease_token, p_error_code: error?.code ?? 'WORKER_ERROR', p_error_message: error?.message ?? String(error) });
  }
}

/** Run one claimed job. A stale/expired lease cannot complete a job because every mutation is token-fenced. */
export async function runClaimedJob(queue, job, handler, parentSignal, onFinished, onFailed) {
  if (!job || !job.id || !job.lease_token || typeof handler !== 'function') throw new TypeError('A leased job and handler are required');
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal?.reason ?? new Error('Worker shutdown requested'));
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true });
  let heartbeatBusy = false;
  const intervalMs = Math.max(5000, Math.floor((queue.leaseSeconds ?? 90) * 1000 / 3));
  let result;
  const timer = setInterval(async () => {
    if (heartbeatBusy || controller.signal.aborted) return;
    heartbeatBusy = true;
    try { await queue.heartbeat(job); }
    catch (error) { controller.abort(error); }
    finally { heartbeatBusy = false; }
  }, intervalMs);
  try {
    result = await handler(job.payload, { job, signal: controller.signal, heartbeat: progress => queue.heartbeat(job, progress) });
    if (controller.signal.aborted) throw controller.signal.reason ?? new Error('Render job lease was lost');
    const accepted = await queue.finish(job, result);
    if (accepted === false || (Array.isArray(accepted) && accepted[0] === false)) throw new Error('Render job lease expired before completion');
    if (typeof onFinished === 'function') {
      try { await onFinished(job, result); }
      catch { /* The lease-fenced job is already succeeded; post-success cleanup cannot roll it back. */ }
    }
    return { status: 'succeeded', result };
  } catch (error) {
    await queue.fail(job, error).catch(() => {});
    if (typeof onFailed === 'function') {
      try { await onFailed(job, error, result); }
      catch { /* Terminal cleanup must not hide the original render failure. */ }
    }
    throw error;
  } finally {
    clearInterval(timer);
    parentSignal?.removeEventListener('abort', abortFromParent);
  }
}

function waitForWork(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function runDistributedRenderPool({ queue, handler, concurrency = 1, pollIntervalMs = 1500, idleTimeoutMs = 0, signal, onError = () => {}, onFinished = async () => {}, onFailed = async () => {} }) {
  if (!queue || typeof queue.claim !== 'function' || typeof handler !== 'function') throw new TypeError('A queue and render handler are required');
  if (!signal || typeof signal.addEventListener !== 'function') throw new TypeError('An AbortSignal is required to stop the worker pool safely');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new TypeError('concurrency must be from 1 to 32');
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60000) throw new TypeError('pollIntervalMs must be from 100 to 60000');
  if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 0 || idleTimeoutMs > 3600000 || (idleTimeoutMs > 0 && idleTimeoutMs < 1000)) throw new TypeError('idleTimeoutMs must be 0 (disabled) or 1000..3600000');
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(signal.reason ?? new Error('Worker shutdown requested'));
  if (signal.aborted) abortFromParent();
  else signal.addEventListener('abort', abortFromParent, { once: true });
  const poolSignal = controller.signal;
  let lastWorkAt = Date.now();
  let activeJobs = 0;
  let pendingClaims = 0;
  const loop = async () => {
    while (!poolSignal.aborted) {
      try {
        pendingClaims += 1;
        let job;
        try { job = await queue.claim(); }
        finally { pendingClaims -= 1; }
        if (!job) {
          if (idleTimeoutMs > 0 && activeJobs === 0 && pendingClaims === 0 && Date.now() - lastWorkAt >= idleTimeoutMs) {
            controller.abort(new Error('Worker idle timeout reached; no queued render jobs remain'));
            break;
          }
          await waitForWork(pollIntervalMs, poolSignal);
          continue;
        }
        activeJobs += 1;
        lastWorkAt = Date.now();
        try { await runClaimedJob(queue, job, handler, poolSignal, async (finishedJob, result) => {
          try { await onFinished(finishedJob, result); }
          catch (error) { try { onError(error); } catch { /* Cleanup errors must not undo a completed render. */ } }
        }, async (failedJob, failure, result) => {
          try { await onFailed(failedJob, failure, result); }
          catch (error) { try { onError(error); } catch { /* Cleanup errors must not hide the original render failure. */ } }
        }); }
        finally { activeJobs -= 1; lastWorkAt = Date.now(); }
      } catch (error) {
        if (poolSignal.aborted) break;
        try { onError(error); } catch { /* Logging callbacks must not terminate the worker loop. */ }
        await waitForWork(pollIntervalMs, poolSignal);
      }
    }
  };
  try { await Promise.all(Array.from({ length: concurrency }, loop)); }
  finally { signal.removeEventListener('abort', abortFromParent); }
}
