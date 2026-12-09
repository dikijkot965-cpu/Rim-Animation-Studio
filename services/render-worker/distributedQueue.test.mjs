import test from 'node:test';
import assert from 'node:assert/strict';
import { SupabaseRenderQueue, runClaimedJob, runDistributedRenderPool } from './distributedQueue.mjs';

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

test('enqueue, status and owner-scoped cancellation use the privileged REST API', async () => {
  const calls=[];
  const jobId='33333333-3333-4333-8333-333333333333';
  const row={id:jobId,status:'queued',project_id:'p1',scene_id:'s1',payload:{ownerId:'11111111-1111-4111-8111-111111111111'}};
  const fetchImpl=async(url,options)=>{
    calls.push({url,options});
    if(options.method==='POST') return {ok:true,status:201,json:async()=>[row],text:async()=>''};
    if(options.method==='PATCH') return {ok:true,status:200,json:async()=>[{...row,status:'cancelled'}],text:async()=>''};
    return {ok:true,status:200,json:async()=>[row],text:async()=>''};
  };
  const queue=new SupabaseRenderQueue({url:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl});
  assert.equal((await queue.enqueue({projectId:'p1',sceneId:'s1',idempotencyKey:'user-1:once',payload:row.payload})).id,jobId);
  assert.equal((await queue.get(jobId)).status,'queued');
  assert.equal((await queue.cancel(jobId,'11111111-1111-4111-8111-111111111111')).status,'cancelled');
  assert.ok(calls[0].url.includes('/rest/v1/rim_render_jobs'));
  assert.ok(calls.some(call=>call.url.includes('payload->>ownerId=eq.')));
  assert.match(calls[0].options.headers.authorization,/^Bearer /);
});
test('enqueue rejects dot-only identifiers and malformed idempotency keys before network access', async () => {
  const queue = new SupabaseRenderQueue({ url: 'https://example.supabase.co', serviceRoleKey: 's'.repeat(40), fetchImpl: async () => { throw new Error('network must not be called'); } });
  await assert.rejects(queue.enqueue({ projectId: '.', sceneId: 's1', idempotencyKey: 'key-1', payload: {} }), /project or scene ID/);
  await assert.rejects(queue.enqueue({ projectId: 'p1', sceneId: 's1', idempotencyKey: 'bad/key', payload: {} }), /idempotency key/);
});

test('worker pool requires an AbortSignal for controlled shutdown', async () => {
  await assert.rejects(runDistributedRenderPool({queue:{claim:async()=>null},handler:async()=>{},concurrency:1}),/AbortSignal/);
});

test('idempotency key cannot be reused for a different project payload',async()=>{
  const row={id:'33333333-3333-4333-8333-333333333333',status:'queued',project_id:'p1',scene_id:'s1',payload:{frameCount:12}};
  const fetchImpl=async(url,options)=>{
    if(options.method==='POST') return {ok:false,status:409,json:async()=>({}),text:async()=>'duplicate key violates unique constraint'};
    return {ok:true,status:200,json:async()=>[row],text:async()=>''};
  };
  const queue=new SupabaseRenderQueue({url:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl});
  await assert.rejects(queue.enqueue({projectId:'p1',sceneId:'s1',idempotencyKey:'same-key',payload:{frameCount:24}}),/different render payload/);
});


test('worker pool abort propagates to an active render and releases its lease', async () => {
  const parent = new AbortController();
  const calls = [];
  let claims = 0;
  const queue = {
    leaseSeconds: 15,
    claim: async () => (++claims === 1 ? { id: 'job-1', lease_token: 'lease-1', payload: {} } : null),
    heartbeat: async () => true,
    finish: async () => { calls.push('finish'); return true; },
    fail: async (_job, error) => { calls.push(['fail', error.message]); return true; },
  };
  const running = runDistributedRenderPool({
    queue, concurrency: 1, pollIntervalMs: 100, signal: parent.signal,
    handler: async (_payload, context) => new Promise((_resolve, reject) => {
      context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
    }),
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  parent.abort(new Error('test shutdown'));
  await running;
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'fail');
  assert.match(calls[0][1], /test shutdown/);
});


test('owner-scoped reads and cancellation never return another account render job', async () => {
  const ownerA='11111111-1111-4111-8111-111111111111';
  const ownerB='22222222-2222-4222-8222-222222222222';
  const jobId='33333333-3333-4333-8333-333333333333';
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push({url,options});
    if(options.method==='PATCH') return {ok:true,status:200,json:async()=>[],text:async()=>''};
    return {ok:true,status:200,json:async()=>[],text:async()=>''};
  };
  const queue=new SupabaseRenderQueue({url:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl});
  await assert.rejects(queue.get(jobId,ownerA),/not found/);
  await assert.rejects(queue.cancel(jobId,ownerA),/not found/);
  assert.ok(calls.every(call=>call.url.includes('payload->>ownerId=eq.'+ownerA)));
  assert.equal(calls.some(call=>call.url.includes('payload->>ownerId=eq.'+ownerB)),false);
  assert.equal(calls.some(call=>call.options.method==='PATCH'),true);
});


test('scheduled worker exits after the queue stays empty for the configured idle window', async () => {
  const controller = new AbortController();
  let claims = 0;
  const started = Date.now();
  await runDistributedRenderPool({
    queue: { claim: async () => { claims += 1; return null; } },
    handler: async () => {}, concurrency: 1, pollIntervalMs: 100, idleTimeoutMs: 1000,
    signal: controller.signal,
  });
  const elapsed = Date.now() - started;
  assert.ok(claims >= 2, 'worker should poll the queue before exiting');
  assert.ok(elapsed >= 900 && elapsed < 3000, 'worker should stop close to the configured idle window');
  assert.equal(controller.signal.aborted, false, 'idle shutdown must not mutate the caller-owned signal');
});

test('worker pool rejects invalid idle shutdown values', async () => {
  const controller = new AbortController();
  await assert.rejects(runDistributedRenderPool({
    queue: { claim: async () => null }, handler: async () => {}, signal: controller.signal, idleTimeoutMs: 500,
  }), /idleTimeoutMs/);
});


test('post-success cleanup hook runs only after lease-fenced queue completion', async () => {
  const calls = [];
  const queue = {
    leaseSeconds: 15,
    heartbeat: async () => true,
    finish: async () => { calls.push('finish'); return true; },
    fail: async () => { calls.push('fail'); return true; },
  };
  const result = await runClaimedJob(
    queue,
    { id: 'job-cleanup', lease_token: 'lease-cleanup', payload: {} },
    async () => ({ artifact: 'private.mp4' }),
    undefined,
    async (_job, artifact) => { calls.push('cleanup:' + artifact.artifact); },
  );
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(calls, ['finish', 'cleanup:private.mp4']);
});


test('post-success cleanup failure does not retry or fail an already completed render', async () => {
  const calls = [];
  const queue = {
    leaseSeconds: 15,
    heartbeat: async () => true,
    finish: async () => { calls.push('finish'); return true; },
    fail: async () => { calls.push('fail'); return true; },
  };
  const result = await runClaimedJob(
    queue,
    { id: 'job-cleanup-error', lease_token: 'lease-cleanup-error', payload: {} },
    async () => ({ artifact: 'private.mp4' }),
    undefined,
    async () => { calls.push('cleanup'); throw new Error('storage cleanup unavailable'); },
  );
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(calls, ['finish', 'cleanup']);
});


test('lease-fenced completion rejection passes the uncommitted artifact to failure cleanup',async()=>{
  const calls=[];
  const artifact={bucket:'rim-render-artifacts',path:'owner/project/scene/renders/job-lease.mp4',sha256:'abc'};
  const queue={
    leaseSeconds:15,
    heartbeat:async()=>true,
    finish:async()=>{calls.push('finish');return false;},
    fail:async()=>{calls.push('fail');return false;},
  };
  await assert.rejects(runClaimedJob(
    queue,
    {id:'job-lease',lease_token:'lease-1',payload:{}},
    async()=>artifact,
    undefined,
    async()=>{calls.push('finished');},
    async(_job,error,result)=>{calls.push(['cleanup',error.message,result]);},
  ),/lease expired/);
  assert.equal(calls[0],'finish');
  assert.equal(calls[1],'fail');
  assert.deepEqual(calls[2],['cleanup','Render job lease expired before completion',artifact]);
});

test('worker pool forwards rejected attempt artifacts to its terminal cleanup callback',async()=>{
  const controller=new AbortController();
  const artifact={path:'owner/project/scene/renders/job-attempt.mp4'};
  const received=[];
  let claims=0;
  const queue={
    leaseSeconds:15,
    claim:async()=>++claims===1?{id:'job-1',lease_token:'lease-1',payload:{}}:null,
    heartbeat:async()=>true,
    finish:async()=>false,
    fail:async()=>false,
  };
  const running=runDistributedRenderPool({
    queue,concurrency:1,pollIntervalMs:100,signal:controller.signal,
    handler:async()=>artifact,
    onFailed:async(_job,error,result)=>{received.push({error:error.message,result});controller.abort(new Error('test complete'));},
  });
  await running;
  assert.deepEqual(received,[{error:'Render job lease expired before completion',result:artifact}]);
});

test('terminal failure hook runs after queue failure handling and cannot mask the original error', async () => {
  const calls = [];
  const queue = {
    leaseSeconds: 15,
    heartbeat: async () => true,
    finish: async () => true,
    fail: async () => { calls.push('fail'); return true; },
  };
  await assert.rejects(runClaimedJob(
    queue,
    { id: 'job-terminal', lease_token: 'lease-terminal', payload: {} },
    async () => { throw new Error('render failed'); },
    undefined,
    async () => { calls.push('finished'); },
    async (_job, error) => { calls.push('cleanup:' + error.message); throw new Error('cleanup unavailable'); },
  ), /render failed/);
  assert.deepEqual(calls, ['fail', 'cleanup:render failed']);
});


test('queue lists terminal jobs awaiting source cleanup and persists a cleanup marker',async()=>{
  const jobId='33333333-3333-4333-8333-333333333333';
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push({url,options});
    return {ok:true,status:200,json:async()=>options.method==='PATCH'?[{id:jobId}]:[{id:jobId,status:'failed',payload:{frameCount:1}}],text:async()=>''};
  };
  const queue=new SupabaseRenderQueue({url:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl});
  const rows=await queue.listPendingSourceFrameCleanup({limit:25});
  assert.equal(rows[0].id,jobId);
  assert.match(calls[0].url,/status=in\.\(succeeded,failed,cancelled\)/);
  assert.match(calls[0].url,/source_frames_cleaned_at=is\.null/);
  assert.match(calls[0].url,/limit=25/);
  assert.equal(await queue.markSourceFramesCleaned(jobId),true);
  assert.equal(calls[1].options.method,'PATCH');
  assert.match(calls[1].url,/source_frames_cleaned_at=is\.null/);
  assert.ok(JSON.parse(calls[1].options.body).source_frames_cleaned_at);
  await assert.rejects(queue.markSourceFramesCleaned('not-a-uuid'),/job ID/);
});


test('cleanup marker treats a concurrently persisted marker as idempotent success',async()=>{
  const jobId='33333333-3333-4333-8333-333333333333';
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push({url,options});
    if(options.method==='PATCH') return {ok:true,status:200,json:async()=>[],text:async()=>''};
    return {ok:true,status:200,json:async()=>[{source_frames_cleaned_at:'2026-12-09T07:00:00.000Z'}],text:async()=>''};
  };
  const queue=new SupabaseRenderQueue({url:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl});
  assert.equal(await queue.markSourceFramesCleaned(jobId),true);
  assert.equal(calls.length,2);
  assert.equal(calls[1].options.method,undefined);
  assert.match(calls[1].url,/select=source_frames_cleaned_at/);
});
