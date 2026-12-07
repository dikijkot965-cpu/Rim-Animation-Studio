import test from 'node:test';
import assert from 'node:assert/strict';
import { SupabaseRenderQueue, runClaimedJob } from './distributedQueue.mjs';

test('claims jobs through authenticated Supabase RPC and fences completion by lease token', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const name = url.split('/').at(-1);
    const body = name === 'rim_claim_render_job'
      ? [{ id: 'job-1', lease_token: 'lease-1', payload: { scene: 'scene-1' } }]
      : true;
    return { ok: true, json: async () => body };
  };
  const queue = new SupabaseRenderQueue({ url: 'https://example.supabase.co', serviceRoleKey: 's'.repeat(40), workerId: 'worker-01', fetchImpl });
  const job = await queue.claim();
  assert.equal(job.id, 'job-1');
  await runClaimedJob(queue, job, async (payload, ctx) => { assert.equal(payload.scene, 'scene-1'); await ctx.heartbeat(50); return { output: 'r2://renders/one.mp4' }; });
  assert.deepEqual(calls.map(x=>x.url.split('/').at(-1)), ['rim_claim_render_job','rim_heartbeat_render_job','rim_finish_render_job']);
  assert.match(calls[0].options.headers.authorization, /^Bearer /);
});
test('rejects insecure endpoints and short credentials', () => {
  assert.throws(() => new SupabaseRenderQueue({ url: 'http://localhost', serviceRoleKey: 's'.repeat(40) }), /HTTPS/);
  assert.throws(() => new SupabaseRenderQueue({ url: 'https://example.supabase.co', serviceRoleKey: 'short' }), /service role/);
});
