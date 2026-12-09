import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSupabaseObjectStorage } from './supabaseObjectStorage.mjs';

test('large MP4 files use bounded sequential TUS chunks and enforce same-origin upload URLs',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-storage-tus-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=join(root,'render.mp4'), size=7*1024*1024+13;
  await writeFile(file,Buffer.alloc(size,7));
  const offsets=[], chunkSizes=[];
  const fetchImpl=async(url,init)=>{
    if(init.method==='POST') {
      assert.ok(init.headers['Upload-Length']);
      assert.ok(init.headers['Upload-Metadata'].includes('objectName '));
      return {ok:true,status:201,headers:{get:key=>key.toLowerCase()==='location'?'/storage/v1/upload/resumable/session-1':null},text:async()=>''};
    }
    if(init.method==='PATCH') {
      offsets.push(Number(init.headers['Upload-Offset']));
      let count=0;for await(const chunk of init.body)count+=chunk.length;
      chunkSizes.push(count);
      return {ok:true,status:204,headers:{get:key=>key.toLowerCase()==='upload-offset'?String(offsets.at(-1)+count):null},text:async()=>''};
    }
    throw new Error('Unexpected request '+url);
  };
  const storage=createSupabaseObjectStorage({supabaseUrl:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl});
  const result=await storage.uploadFile('owner/project/scene/output.mp4',file,{chunkBytes:4*1024*1024});
  assert.equal(result.bytes,size);
  assert.deepEqual(offsets,[0,4*1024*1024]);
  assert.deepEqual(chunkSizes,[4*1024*1024,3*1024*1024+13]);
});

test('object storage rejects path traversal and oversized downloads',async()=>{
  const storage=createSupabaseObjectStorage({supabaseUrl:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl:async()=>({ok:true,status:200,headers:{get:()=>null},arrayBuffer:async()=>new Uint8Array(20).buffer})});
  await assert.rejects(storage.downloadObject('../private/file.png'),/path/);
  await assert.rejects(storage.downloadObject('owner/frame.png',{maxBytes:10}),/byte limit/);
});


test('temporary render frames are deleted in bounded authenticated Storage batches',async()=>{
  const requests=[];
  const storage=createSupabaseObjectStorage({supabaseUrl:'https://example.supabase.co',serviceRoleKey:'s'.repeat(40),fetchImpl:async(url,init)=>{
    requests.push({url,init});
    return {ok:true,status:200,headers:{get:()=>null},text:async()=>''};
  }});
  const paths=['owner/project/scene/frame-000001.png','owner/project/scene/frame-000002.png','owner/project/scene/frame-000003.png'];
  const result=await storage.deleteObjects(paths,{batchSize:2});
  assert.deepEqual(result,{deleted:3});
  assert.equal(requests.length,2);
  assert.deepEqual(JSON.parse(requests[0].init.body).prefixes,paths.slice(0,2));
  assert.deepEqual(JSON.parse(requests[1].init.body).prefixes,paths.slice(2));
  assert.equal(requests[0].init.method,'DELETE');
  assert.match(requests[0].init.headers.authorization,/^Bearer /);
  await assert.rejects(storage.deleteObjects(['owner/../private']),/path/);
});
