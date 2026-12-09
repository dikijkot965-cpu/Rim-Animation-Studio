import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderStoredFrames, cleanupStoredFrames, cleanupTerminalSourceFrames } from './distributedRenderer.mjs';

function png(width,height) {
  const b=Buffer.alloc(24);Buffer.from([137,80,78,71,13,10,26,10]).copy(b);b.writeUInt32BE(13,8);b.write('IHDR',12,'ascii');b.writeUInt32BE(width,16);b.writeUInt32BE(height,20);return b;
}
test('distributed renderer downloads bounded frames, encodes and uploads an immutable MP4 result',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-render-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ffmpeg=join(root,'fake-ffmpeg.sh');
  await writeFile(ffmpeg,'#!/bin/sh\nfor arg do output="$arg"; done\nprintf "mp4-fixture" > "$output"\n');
  await chmod(ffmpeg,0o700);
  const uploaded=[];
  const storage={bucket:'rim-render-artifacts',async downloadObject(path){assert.match(path,/frames\/frame-00000[12]\.png$/);return png(320,180);},async uploadFile(path,filePath){uploaded.push({path,bytes:await readFile(filePath)});}};
  const progress=[];
  const result=await renderStoredFrames({ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',inputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/frames',outputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/renders',width:320,height:180,fps:24,frameCount:2},{job:{id:'33333333-3333-4333-8333-333333333333'},heartbeat:async p=>progress.push(p),signal:new AbortController().signal},{storage,ffmpegPath:ffmpeg,tempRoot:root});
  assert.equal(result.frameCount,2);
  assert.equal(result.bytes,11);
  assert.equal(uploaded.length,1);
  assert.match(uploaded[0].path,/33333333-3333-4333-8333-333333333333\.mp4$/);
  assert.ok(progress.includes(99));
});
test('distributed renderer rejects storage paths outside the owner namespace',async()=>{
  const storage={bucket:'x'};
  await assert.rejects(renderStoredFrames({ownerId:'11111111-1111-4111-8111-111111111111',projectId:'p',sceneId:'s',inputPrefix:'other-user/frames',outputPrefix:'11111111-1111-4111-8111-111111111111/p/s/out',width:320,height:180,fps:24,frameCount:1},{job:{id:'33333333-3333-4333-8333-333333333333'},heartbeat:async()=>{},signal:new AbortController().signal},{storage}),/owner's storage namespace/);
});


test('distributed renderer rejects identical input/output prefixes before touching storage',async()=>{
  const prefix='11111111-1111-4111-8111-111111111111/project-1/scene-1/shared';
  const storage={bucket:'rim-render-artifacts',downloadObject:async()=>{throw new Error('storage must not be accessed');}};
  await assert.rejects(renderStoredFrames({
    ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',
    inputPrefix:prefix,outputPrefix:prefix,width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333'},heartbeat:async()=>{},signal:new AbortController().signal},{storage}),/must be different/);
});

test('distributed renderer rejects control characters in storage path segments',async()=>{
  const storage={bucket:'rim-render-artifacts'};
  await assert.rejects(renderStoredFrames({
    ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',
    inputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/frame\nset',
    outputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/output',
    width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333'},heartbeat:async()=>{},signal:new AbortController().signal},{storage}),/normalized path/);
});


test('post-success cleanup deletes only the exact owner/project/scene frame sequence',async()=>{
  const ownerId='11111111-1111-4111-8111-111111111111';
  const prefix=ownerId+'/project-1/scene-1/run-123';
  let deleted=[];
  const result=await cleanupStoredFrames({ownerId,projectId:'project-1',sceneId:'scene-1',inputPrefix:prefix,outputPrefix:prefix+'/output',width:320,height:180,fps:24,frameCount:2},{deleteObjects:async paths=>{deleted=paths;return {deleted:paths.length};}});
  assert.deepEqual(result,{deleted:2});
  assert.deepEqual(deleted,[prefix+'/frame-000001.png',prefix+'/frame-000002.png']);
});

test('post-success cleanup rejects a path from another project before storage deletion',async()=>{
  let touched=false;
  await assert.rejects(cleanupStoredFrames({ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',inputPrefix:'11111111-1111-4111-8111-111111111111/project-2/scene-1/run',outputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/out',width:320,height:180,fps:24,frameCount:1},{deleteObjects:async()=>{touched=true;}}),/declared project and scene/);
  assert.equal(touched,false);
});


test('terminal cleanup recovery retries unmarked terminal jobs and persists the marker after deletion',async()=>{
  const ownerId='11111111-1111-4111-8111-111111111111';
  const prefix=ownerId+'/project-1/scene-1/run-recovery';
  const marked=[];
  const deleted=[];
  const rows=[
    {id:'33333333-3333-4333-8333-333333333333',project_id:'project-1',scene_id:'scene-1',status:'succeeded',payload:{ownerId,projectId:'project-1',sceneId:'scene-1',inputPrefix:prefix,outputPrefix:prefix+'/output',width:320,height:180,fps:24,frameCount:2}},
    {id:'44444444-4444-4444-8444-444444444444',project_id:'project-1',scene_id:'scene-1',status:'failed',payload:{ownerId,projectId:'project-1',sceneId:'scene-1',inputPrefix:prefix,outputPrefix:prefix+'/output',width:320,height:180,fps:24,frameCount:1}},
  ];
  const queue={
    listPendingSourceFrameCleanup:async({limit})=>{assert.equal(limit,50);return rows;},
    markSourceFramesCleaned:async id=>{marked.push(id);return true;},
  };
  const storage={deleteObjects:async paths=>{deleted.push(paths);return {deleted:paths.length};}};
  const result=await cleanupTerminalSourceFrames(queue,storage);
  assert.deepEqual(result,{candidates:2,cleanedFrames:3,deferred:0});
  assert.deepEqual(marked,rows.map(row=>row.id));
  assert.equal(deleted.length,2);
});

test('terminal cleanup recovery rejects row/payload project or scene identity mismatches',async()=>{
  let touched=false,marked=false;
  const ownerId='11111111-1111-4111-8111-111111111111';
  const queue={
    listPendingSourceFrameCleanup:async()=>[{id:'33333333-3333-4333-8333-333333333333',project_id:'project-2',scene_id:'scene-1',status:'failed',payload:{ownerId,projectId:'project-1',sceneId:'scene-1',inputPrefix:ownerId+'/project-1/scene-1/run',outputPrefix:ownerId+'/project-1/scene-1/out',width:320,height:180,fps:24,frameCount:1}}],
    markSourceFramesCleaned:async()=>{marked=true;return true;},
  };
  const result=await cleanupTerminalSourceFrames(queue,{deleteObjects:async()=>{touched=true;return {deleted:1};}});
  assert.deepEqual(result,{candidates:1,cleanedFrames:0,deferred:1});
  assert.equal(touched,false);
  assert.equal(marked,false);
});

test('terminal cleanup recovery never marks rows whose source paths fail validation',async()=>{
  let marked=false,touched=false;
  const ownerId='11111111-1111-4111-8111-111111111111';
  const queue={
    listPendingSourceFrameCleanup:async()=>[{id:'33333333-3333-4333-8333-333333333333',project_id:'project-1',scene_id:'scene-1',status:'cancelled',payload:{ownerId,projectId:'project-1',sceneId:'scene-1',inputPrefix:ownerId+'/project-2/scene-1/frames',outputPrefix:ownerId+'/project-1/scene-1/output',width:320,height:180,fps:24,frameCount:1}}],
    markSourceFramesCleaned:async()=>{marked=true;return true;},
  };
  const result=await cleanupTerminalSourceFrames(queue,{deleteObjects:async()=>{touched=true;return {deleted:1};}},{onError:()=>{}});
  assert.deepEqual(result,{candidates:1,cleanedFrames:0,deferred:1});
  assert.equal(marked,false);
  assert.equal(touched,false);
});


test('distributed renderer force-kills an FFmpeg child that ignores SIGTERM after cancellation',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-abort-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ffmpeg=join(root,'ignore-term.mjs');
  const marker=join(root,'ffmpeg-started');
  await writeFile(ffmpeg,'#!'+process.execPath+'\\nimport { writeFileSync } from "node:fs";\\nwriteFileSync('+JSON.stringify(marker)+',"started");\\nprocess.on("SIGTERM",()=>{});\\nsetInterval(()=>{},1000);\\n');
  await chmod(ffmpeg,0o700);
  const controller=new AbortController();
  const prefix='11111111-1111-4111-8111-111111111111/project-1/scene-1/frames';
  const rendering=renderStoredFrames({
    ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',
    inputPrefix:prefix,outputPrefix:prefix+'/out',width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333'},heartbeat:async()=>{},signal:controller.signal},{
    storage:{bucket:'rim-render-artifacts',downloadObject:async()=>png(320,180)},
    ffmpegPath:ffmpeg,tempRoot:root,limits:{renderTimeoutMs:5000,abortGraceMs:100},
  });
  const waitStarted=async()=>{
    const deadline=Date.now()+2000;
    while(Date.now()<deadline){
      try{await stat(marker);return;}catch{}
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    throw new Error('fake FFmpeg process did not start');
  };
  await waitStarted();
  const abortedAt=Date.now();
  controller.abort(new Error('test cancellation'));
  await assert.rejects(rendering,/test cancellation/);
  assert.ok(Date.now()-abortedAt<2500,'uncooperative FFmpeg child should be force-killed promptly');
});
