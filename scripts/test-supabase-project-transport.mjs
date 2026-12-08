import test from 'node:test';
import assert from 'node:assert/strict';
import { createCloudProjectSync } from '../src/storage/cloudProjectSync.mjs';
import { createSupabaseProjectTransport } from '../src/storage/supabaseProjectTransport.mjs';

test('Supabase transport stores immutable project bytes and restores the authenticated head', async () => {
  const userId='11111111-1111-4111-8111-111111111111';
  const revision='22222222-2222-4222-8222-222222222222';
  const bytes=new TextEncoder().encode('supabase cloud project');
  let head=null, metadata=null; const objects=new Map();
  const calls=[];
  const fetchImpl=async (url,init={}) => {
    calls.push({url,init});
    assert.equal(init.headers.authorization,'Bearer '+ 'u'.repeat(32));
    if (url.includes('/rest/v1/rim_project_heads?')) return response(true,200,head?[{revision_id:head}]:[]);
    if (url.includes('/storage/v1/object/rim-projects/')) { objects.set(url.split('/storage/v1/object/rim-projects/')[1].split('/').map(decodeURIComponent).join('/'),new Uint8Array(init.body)); return response(true,200,{}); }
    if (url.includes('/storage/v1/object/rim-render-artifacts/')) { objects.set(url.split('/storage/v1/object/rim-render-artifacts/')[1].split('/').map(decodeURIComponent).join('/'),new Uint8Array(init.body)); return response(true,200,{}); }
    if (url.includes('/rest/v1/rpc/rim_commit_project_revision')) {
      const body=JSON.parse(init.body); assert.equal(body.p_expected_revision,head);
      head=revision; metadata={id:revision,sha256:body.p_sha256,bytes:body.p_bytes,storage_path:body.p_storage_path,created_at:'2026-12-07T00:00:00.000Z'};
      return response(true,200,revision);
    }
    if (url.includes('/rest/v1/rim_project_revisions?')) return response(true,200,[metadata]);
    if (url.includes('/storage/v1/object/authenticated/')) {
      const bucketAndPath=url.split('/storage/v1/object/authenticated/')[1];
      const slash=bucketAndPath.indexOf('/');
      const key=bucketAndPath.slice(slash+1).split('/').map(decodeURIComponent).join('/');
      const stored=objects.get(key);
      if(!stored) return response(false,404,{message:'Object not found'});
      return {ok:true,status:200,arrayBuffer:async()=>stored.buffer.slice(stored.byteOffset,stored.byteOffset+stored.byteLength),text:async()=>''};
    }
    throw new Error('Unexpected URL '+url);
  };
  const transport=createSupabaseProjectTransport({supabaseUrl:'https://project.supabase.co',anonKey:'a'.repeat(24),accessToken:'u'.repeat(32),userId,fetchImpl});
  const sync=createCloudProjectSync({transport});
  const assetBytes=new TextEncoder().encode('character-reference-image');
  const pushed=await sync.push('episode.rimanim',bytes,null,[{id:'asset-1',name:'cat-reference.png',type:'image/png',bytes:assetBytes}]);
  assert.equal(pushed.status,'synced');
  const pulled=await sync.pull('episode.rimanim');
  assert.equal(pulled.status,'downloaded');
  assert.deepEqual([...pulled.bytes],[...bytes]);
  assert.equal(pulled.assets.length,1);
  assert.equal(pulled.assets[0].id,'asset-1');
  assert.deepEqual([...pulled.assets[0].bytes],[...assetBytes]);
  for (const unsafeName of ['../escape.png', '..\\escape.png', 'bad\u0000.png']) {
    await assert.rejects(transport.putProject({
      name:'episode.rimanim',bytes,sha256:pushed.sha256,expectedRevision:pushed.revision,
      assets:[{id:'asset-bad',name:unsafeName,type:'image/png',bytes:assetBytes}],
    }),/Cloud asset filename is invalid/);
  }
  assert.equal((await transport.listProjectRevisions('episode.rimanim')).length,1);
  assert.equal((await sync.restore('episode.rimanim',revision,pushed.revision)).status,'synced');
  assert.ok(calls.some(call=>call.url.includes('/rpc/rim_commit_project_revision')));
  assert.ok(calls.some(call=>call.url.includes('/assets-manifest.json')));
  const assetKey=[...objects.keys()].find(key=>key.endsWith('/assets/asset-1'));
  const originalAssetBytes = new Uint8Array(objects.get(assetKey));
  objects.get(assetKey)[0]^=0xff;
  await assert.rejects(transport.getProjectRevision('episode.rimanim',revision),/integrity verification/);
  objects.set(assetKey, originalAssetBytes);
  const manifestKey=[...objects.keys()].find(key=>key.endsWith('/assets-manifest.json'));
  const originalManifestBytes = new Uint8Array(objects.get(manifestKey));
  objects.delete(manifestKey);
  const legacyRevision = await transport.getProjectRevision('episode.rimanim',revision);
  assert.deepEqual(legacyRevision.assets, []);
  objects.set(manifestKey, originalManifestBytes);
  objects.delete(assetKey);
  await assert.rejects(transport.getProjectRevision('episode.rimanim',revision),/HTTP 404/);
  const frame=Buffer.alloc(24);Buffer.from([137,80,78,71,13,10,26,10]).copy(frame);frame.writeUInt32BE(13,8);frame.write('IHDR',12,'ascii');frame.writeUInt32BE(320,16);frame.writeUInt32BE(180,20);
  const uploadedFrame=await transport.uploadRenderFrame({projectId:'project-1',sceneId:'scene-1',renderId:'render-1',frameNumber:1,bytes:frame,width:320,height:180});
  assert.equal(uploadedFrame.path,userId+'/project-1/scene-1/render-1/frame-000001.png');
  const validStoragePath = metadata.storage_path;
  metadata.storage_path = userId + '/../other-project/' + metadata.sha256;
  await assert.rejects(transport.getProjectRevision('episode.rimanim',revision),/storage path does not match/);
  metadata.storage_path = validStoragePath;
  const validBytes = metadata.bytes;
  metadata.bytes = 64 * 1024 * 1024 + 1;
  await assert.rejects(transport.getProjectRevision('episode.rimanim',revision),/64 MiB limit/);
  metadata.bytes = validBytes;
});

test('Supabase transport requires HTTPS and a user-scoped credential', () => {
  assert.throws(()=>createSupabaseProjectTransport({supabaseUrl:'http://project.supabase.co',anonKey:'a'.repeat(24),accessToken:'u'.repeat(32),userId:'11111111-1111-4111-8111-111111111111'}),/HTTPS/);
  assert.throws(()=>createSupabaseProjectTransport({supabaseUrl:'https://project.supabase.co',anonKey:'a'.repeat(24),accessToken:'u'.repeat(32),userId:'bad'}),/user ID/);
});

function response(ok,status,value) {
  return {ok,status,json:async()=>value,text:async()=>JSON.stringify(value)};
}

test('cloud sync converts a compare-and-swap race into an explicit conflict', async () => {
  let revisionReads = 0;
  const transport = {
    async getRevision() { revisionReads += 1; return revisionReads === 1 ? null : { revision: 'rev-won-by-another-device' }; },
    async putProject() { const error = new Error('stale revision'); error.code = 'REVISION_CONFLICT'; throw error; },
    async getProject() { return null; },
  };
  const sync = createCloudProjectSync({ transport });
  const result = await sync.push('episode.rimanim', new TextEncoder().encode('new local version'), null);
  assert.equal(result.status, 'conflict');
  assert.equal(result.remoteRevision, 'rev-won-by-another-device');
});
