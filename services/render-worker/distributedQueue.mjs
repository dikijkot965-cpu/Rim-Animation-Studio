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
export async function runClaimedJob(queue, job, handler) {
  if (!job || !job.id || !job.lease_token || typeof handler !== 'function') throw new TypeError('A leased job and handler are required');
  try {
    const result = await handler(job.payload, { job, heartbeat: progress => queue.heartbeat(job, progress) });
    const accepted = await queue.finish(job, result);
    if (accepted === false || (Array.isArray(accepted) && accepted[0] === false)) throw new Error('Render job lease expired before completion');
    return { status: 'succeeded', result };
  } catch (error) {
    await queue.fail(job, error).catch(() => {});
    throw error;
  }
}
