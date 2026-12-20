import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderStoredFrames, cleanupStoredFrames, cleanupTerminalSourceFrames, attachAbortEscalation } from './distributedRenderer.mjs';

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
  const result=await renderStoredFrames({ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',inputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/frames',outputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/renders',width:320,height:180,fps:24,frameCount:2},{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async p=>progress.push(p),signal:new AbortController().signal},{storage,ffmpegPath:ffmpeg,tempRoot:root});
  assert.equal(result.frameCount,2);
  assert.equal(result.bytes,11);
  assert.equal(uploaded.length,1);
  assert.match(uploaded[0].path,/33333333-3333-4333-8333-333333333333-55555555-5555-4555-8555-555555555555\.mp4$/);
  assert.ok(progress.includes(99));
});
test('overlapping lease attempts for one job use isolated workspaces and immutable artifact paths',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-overlap-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ffmpeg=join(root,'fake-ffmpeg.sh');
  await writeFile(ffmpeg,'#!/bin/sh\nfor arg do output="$arg"; done\nprintf "mp4-fixture" > "$output"\n');
  await chmod(ffmpeg,0o700);
  const ownerId='11111111-1111-4111-8111-111111111111';
  const jobId='33333333-3333-4333-8333-333333333333';
  const leaseTokens=['55555555-5555-4555-8555-555555555555','66666666-6666-4666-8666-666666666666'];
  const uploaded=[];
  const storage={bucket:'rim-render-artifacts',downloadObject:async()=>png(320,180),uploadFile:async path=>uploaded.push(path)};
  const render=leaseToken=>renderStoredFrames({
    ownerId,projectId:'project-1',sceneId:'scene-1',
    inputPrefix:ownerId+'/project-1/scene-1/frames',
    outputPrefix:ownerId+'/project-1/scene-1/renders',
    width:320,height:180,fps:24,frameCount:1,
  },{job:{id:jobId,lease_token:leaseToken},heartbeat:async()=>{},signal:new AbortController().signal},{
    storage,ffmpegPath:ffmpeg,tempRoot:root,
  });
  const results=await Promise.all(leaseTokens.map(render));
  assert.equal(new Set(results.map(result=>result.path)).size,2);
  assert.equal(new Set(uploaded).size,2);
  for(const leaseToken of leaseTokens) {
    await assert.rejects(readdir(join(root,jobId+'-'+leaseToken)),/ENOENT/);
  }
});

test('distributed renderer removes an uploaded artifact when its final lease heartbeat is rejected',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-orphan-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ffmpeg=join(root,'fake-ffmpeg.sh');
  await writeFile(ffmpeg,'#!/bin/sh\nfor arg do output="$arg"; done\nprintf "mp4-fixture" > "$output"\n');
  await chmod(ffmpeg,0o700);
  const ownerId='11111111-1111-4111-8111-111111111111';
  const uploaded=[],deleted=[];
  const storage={
    bucket:'rim-render-artifacts',
    downloadObject:async()=>png(320,180),
    uploadFile:async(path)=>{uploaded.push(path);},
    deleteObjects:async paths=>{deleted.push(...paths);return {deleted:paths.length};},
  };
  await assert.rejects(renderStoredFrames({
    ownerId,projectId:'project-1',sceneId:'scene-1',
    inputPrefix:ownerId+'/project-1/scene-1/frames',
    outputPrefix:ownerId+'/project-1/scene-1/renders',
    width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async progress=>{if(progress===99)throw new Error('lease lost');},signal:new AbortController().signal},{
    storage,ffmpegPath:ffmpeg,tempRoot:root,
  }),/lease lost/);
  assert.equal(uploaded.length,1);
  assert.deepEqual(deleted,uploaded,'an artifact must be removed if the final lease check rejects publication');
});

test('distributed renderer rejects malformed lease tokens before touching storage',async()=>{
  let touched=false;
  await assert.rejects(renderStoredFrames({
    ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',
    inputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/frames',
    outputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/renders',
    width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'not-a-lease'},heartbeat:async()=>{},signal:new AbortController().signal},{
    storage:{downloadObject:async()=>{touched=true;return png(320,180);}},
  }),/lease token/);
  assert.equal(touched,false);
});

test('distributed renderer rejects storage paths outside the owner namespace',async()=>{
  const storage={bucket:'x'};
  await assert.rejects(renderStoredFrames({ownerId:'11111111-1111-4111-8111-111111111111',projectId:'p',sceneId:'s',inputPrefix:'other-user/frames',outputPrefix:'11111111-1111-4111-8111-111111111111/p/s/out',width:320,height:180,fps:24,frameCount:1},{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:new AbortController().signal},{storage}),/owner's storage namespace/);
});


test('distributed renderer rejects identical input/output prefixes before touching storage',async()=>{
  const prefix='11111111-1111-4111-8111-111111111111/project-1/scene-1/shared';
  const storage={bucket:'rim-render-artifacts',downloadObject:async()=>{throw new Error('storage must not be accessed');}};
  await assert.rejects(renderStoredFrames({
    ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',
    inputPrefix:prefix,outputPrefix:prefix,width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:new AbortController().signal},{storage}),/must be different/);
});

test('distributed renderer rejects control characters in storage path segments',async()=>{
  const storage={bucket:'rim-render-artifacts'};
  await assert.rejects(renderStoredFrames({
    ownerId:'11111111-1111-4111-8111-111111111111',projectId:'project-1',sceneId:'scene-1',
    inputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/frame\nset',
    outputPrefix:'11111111-1111-4111-8111-111111111111/project-1/scene-1/output',
    width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:new AbortController().signal},{storage}),/normalized path/);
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


test('FFmpeg cancellation escalates from SIGTERM to SIGKILL after the bounded grace period',async()=>{
  const controller=new AbortController();
  const calls=[];
  const child={kill:signal=>{calls.push(signal);return true;}};
  const release=attachAbortEscalation(child,controller.signal,100);
  controller.abort(new Error('test cancellation'));
  await new Promise(resolve=>setTimeout(resolve,150));
  release();
  assert.deepEqual(calls,['SIGTERM','SIGKILL']);
});

test('FFmpeg abort escalation validates its child and grace period',()=>{
  const controller=new AbortController();
  assert.throws(()=>attachAbortEscalation({},controller.signal,100),/kill/);
  const child={kill:()=>true};
  assert.throws(()=>attachAbortEscalation(child,controller.signal,50),/graceMs/);
});

test('FFmpeg abort escalation stops its timer when the child closes naturally',async()=>{
  const child=new EventEmitter();
  child.exitCode=null;
  child.signalCode=null;
  const calls=[];
  child.kill=signal=>{calls.push(signal);return true;};
  const controller=new AbortController();
  const release=attachAbortEscalation(child,controller.signal,100);
  controller.abort(new Error('cancel render'));
  assert.deepEqual(calls,['SIGTERM']);
  child.exitCode=0;
  child.emit('close',0,null);
  await new Promise(resolve=>setTimeout(resolve,150));
  release();
  assert.deepEqual(calls,['SIGTERM']);
});

test('FFmpeg abort escalation is idempotent and removes its abort listener on release',async()=>{
  const child=new EventEmitter();
  child.exitCode=null;
  child.signalCode=null;
  const calls=[];
  child.kill=signal=>{calls.push(signal);return true;};
  const controller=new AbortController();
  const release=attachAbortEscalation(child,controller.signal,100);
  release();
  release();
  controller.abort(new Error('late cancellation'));
  await new Promise(resolve=>setTimeout(resolve,120));
  assert.deepEqual(calls,[]);
});


test('distributed render cancellation kills an unresponsive encoder and removes its private workspace',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-cancel-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const marker=join(root,'encoder-ready');
  const ffmpeg=join(root,'unresponsive-ffmpeg.mjs');
  await writeFile(ffmpeg,"#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs';\nprocess.on('SIGTERM',()=>{});\nwriteFileSync("+JSON.stringify(marker)+",'ready');\nsetInterval(()=>{},1000);\n");
  await chmod(ffmpeg,0o700);
  const ownerId='11111111-1111-4111-8111-111111111111';
  const jobId='33333333-3333-4333-8333-333333333333';
  const controller=new AbortController();
  let uploads=0;
  const storage={
    bucket:'rim-render-artifacts',
    downloadObject:async()=>png(320,180),
    uploadFile:async()=>{uploads+=1;},
  };
  const pending=renderStoredFrames({
    ownerId,projectId:'project-1',sceneId:'scene-1',
    inputPrefix:ownerId+'/project-1/scene-1/frames',
    outputPrefix:ownerId+'/project-1/scene-1/renders',
    width:320,height:180,fps:24,frameCount:1,
  },{job:{id:jobId,lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:controller.signal},{
    storage,ffmpegPath:ffmpeg,tempRoot:root,limits:{abortGraceMs:150},
  });
  let ready=false;
  for(let attempt=0;attempt<200;attempt+=1){
    try{await readFile(marker);ready=true;break;}
    catch{await new Promise(resolve=>setTimeout(resolve,10));}
  }
  assert.equal(ready,true,'encoder must start before cancellation is requested');
  controller.abort(new Error('render cancellation integration'));
  await assert.rejects(pending,/render cancellation integration/);
  assert.equal(uploads,0,'cancelled renders must never publish an output artifact');
  await assert.rejects(readdir(join(root,jobId+'-55555555-5555-4555-8555-555555555555')),/ENOENT/,'cancelled render workspace must be removed');
});

test('FFmpeg cancellation force-kills a real child process that acknowledges and ignores SIGTERM',{timeout:10_000},async t=>{
  const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>process.stdout.write('ignored\\n'));setImmediate(()=>{process.stdout.write('ready\\n');setInterval(()=>{},1000)})"],{stdio:['ignore','pipe','ignore']});
  const closed=new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve({code,signal}));
  });
  let output='';
  const waitForLine=(line)=>new Promise((resolve,reject)=>{
    const check=()=>{if(output.includes(line)) resolve();};
    child.stdout.on('data',check);
    child.once('error',reject);
    child.once('close',(code,signal)=>reject(new Error('child exited before emitting '+line.trim()+': '+(signal??code))));
    check();
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',chunk=>{output+=chunk;});
  t.after(()=>{
    if(child.exitCode===null&&child.signalCode===null) child.kill('SIGKILL');
  });
  await waitForLine('ready\n');
  const controller=new AbortController();
  const release=attachAbortEscalation(child,controller.signal,150);
  const startedAt=Date.now();
  controller.abort(new Error('integration cancellation'));
  let timeout;
  let result;
  try {
    await Promise.race([
      waitForLine('ignored\n'),
      closed.then(value=>{throw new Error('child exited after SIGTERM instead of ignoring it: '+(value.signal??value.code));}),
      new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('child did not acknowledge SIGTERM')),1000);}),
    ]);
    clearTimeout(timeout);
    timeout=undefined;
    result=await Promise.race([
      closed,
      new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('child process did not exit after abort escalation')),2500);}),
    ]);
  } finally {
    clearTimeout(timeout);
    release();
  }
  assert.equal(result.signal,'SIGKILL');
  assert.ok(Date.now()-startedAt<2000,'uncooperative child must be terminated within the bounded grace period');
});

test('distributed worker rasterizes an immutable cloud project snapshot into PNG frames before FFmpeg',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-project-render-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ffmpeg=join(root,'fake-ffmpeg.sh');
  await writeFile(ffmpeg,'#!/bin/sh\nfor arg do output="$arg"; done\nprintf "mp4-project-fixture" > "$output"\n');
  await chmod(ffmpeg,0o700);
  const ownerId='11111111-1111-4111-8111-111111111111';
  const project={
    format:'rimanim',schemaVersion:1,id:'project-1',name:'Server rendered scene',
    createdAt:'2026-12-08T00:00:00.000Z',updatedAt:'2026-12-08T00:00:00.000Z',
    settings:{width:320,height:180,fps:24},characters:[],
    scenes:[{id:'scene-1',name:'First scene',durationFrames:2,background:'#ffffff',characters:[],layers:[
      {id:'layer-1',name:'Foreground',visible:true,locked:false,opacity:1,objects:[
        {id:'rect-1',kind:'rect',x:20,y:30,width:80,height:50,stroke:'#111111',fill:'#ff0000',strokeWidth:2,opacity:1,keyframes:[
          {id:'kf-1',frame:1,x:20,y:30,rotation:0,scaleX:1,scaleY:1,opacity:1},
          {id:'kf-2',frame:2,x:120,y:30,rotation:0,scaleX:1,scaleY:1,opacity:1},
        ]},
      ]},
    ]}],
  };
  const sourceProjectRaw=JSON.stringify(project);
  const projectSha256=createHash('sha256').update(sourceProjectRaw,'utf8').digest('hex');
  const uploaded=[],progress=[];
  const storage={bucket:'rim-render-artifacts',downloadObject:async()=>{throw new Error('project render must not download browser frames');},uploadFile:async(path,filePath)=>uploaded.push({path,bytes:await readFile(filePath)})};
  const result=await renderStoredFrames({
    renderMode:'project',ownerId,projectId:'project-1',sceneId:'scene-1',projectSha256,sourceProjectRaw,
    outputPrefix:ownerId+'/project-1/scene-1/renders',width:320,height:180,fps:24,frameCount:2,
  },{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async p=>progress.push(p),signal:new AbortController().signal},{
    storage,ffmpegPath:ffmpeg,tempRoot:root,
  });
  assert.equal(result.frameCount,2);
  assert.equal(result.width,320);
  assert.equal(uploaded.length,1);
  assert.equal(uploaded[0].bytes.toString(),'mp4-project-fixture');
  assert.ok(progress.includes(55));
  assert.ok(progress.includes(99));
  const cleanup=await cleanupStoredFrames({renderMode:'project',ownerId,projectId:'project-1',sceneId:'scene-1',width:320,height:180,fps:24,frameCount:2},storage);
  assert.deepEqual(cleanup,{deleted:0,skipped:true,reason:'Project snapshot renders do not create source-frame storage objects'});
});

test('project renderer rejects a source revision with mismatched project identity or render profile',async()=>{
  const ownerId='11111111-1111-4111-8111-111111111111';
  const project={format:'rimanim',schemaVersion:1,id:'different-project',name:'Bad',createdAt:'2026-12-08T00:00:00.000Z',updatedAt:'2026-12-08T00:00:00.000Z',settings:{width:320,height:180,fps:24},characters:[],scenes:[{id:'scene-1',name:'Scene',durationFrames:1,background:'#ffffff',layers:[],characters:[]}]};
  const sourceProjectRaw=JSON.stringify(project);
  const projectSha256=createHash('sha256').update(sourceProjectRaw,'utf8').digest('hex');
  await assert.rejects(renderStoredFrames({
    renderMode:'project',ownerId,projectId:'project-1',sceneId:'scene-1',projectSha256,sourceProjectRaw,
    outputPrefix:ownerId+'/project-1/scene-1/renders',width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:new AbortController().signal},{storage:{bucket:'rim-render-artifacts'},ffmpegPath:'ffmpeg'}),/identity does not match/);
});

test('project renderer rejects a tampered snapshot even when its project identity remains valid',async()=>{
  const ownerId='11111111-1111-4111-8111-111111111111';
  const project={format:'rimanim',schemaVersion:1,id:'project-1',name:'Integrity test',createdAt:'2026-12-08T00:00:00.000Z',updatedAt:'2026-12-08T00:00:00.000Z',settings:{width:320,height:180,fps:24},characters:[],scenes:[{id:'scene-1',name:'Scene',durationFrames:1,background:'#ffffff',layers:[],characters:[]}]};
  const sourceProjectRaw=JSON.stringify(project);
  const tampered=sourceProjectRaw.replace('Integrity test','Changed after queue');
  await assert.rejects(renderStoredFrames({
    renderMode:'project',ownerId,projectId:'project-1',sceneId:'scene-1',projectSha256:createHash('sha256').update(sourceProjectRaw,'utf8').digest('hex'),sourceProjectRaw:tampered,
    outputPrefix:ownerId+'/project-1/scene-1/renders',width:320,height:180,fps:24,frameCount:1,
  },{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:new AbortController().signal},{storage:{bucket:'rim-render-artifacts'},ffmpegPath:'ffmpeg'}),/SHA-256 does not match/);
});


test('project renderer rejects invalid output byte limits before creating a workspace',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-invalid-output-limit-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ownerId='11111111-1111-4111-8111-111111111111';
  const project={format:'rimanim',schemaVersion:1,id:'project-1',name:'Limit validation',createdAt:'2026-12-08T00:00:00.000Z',updatedAt:'2026-12-08T00:00:00.000Z',settings:{width:320,height:180,fps:24},characters:[],scenes:[{id:'scene-1',name:'Scene',durationFrames:1,background:'#ffffff',layers:[],characters:[]}]};
  const sourceProjectRaw=JSON.stringify(project);
  const payload={renderMode:'project',ownerId,projectId:'project-1',sceneId:'scene-1',projectSha256:createHash('sha256').update(sourceProjectRaw,'utf8').digest('hex'),sourceProjectRaw,outputPrefix:ownerId+'/project-1/scene-1/renders',width:320,height:180,fps:24,frameCount:1};
  for(const maxOutputBytes of [0,-1,NaN,Infinity,1.5]) {
    await assert.rejects(renderStoredFrames(payload,{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:new AbortController().signal},{storage:{bucket:'rim-render-artifacts'},tempRoot:root,limits:{maxOutputBytes}}),{name:'TypeError',message:'Invalid output byte limit'});
  }
  assert.deepEqual(await readdir(root),[],'invalid limits must be rejected before filesystem allocation');
});

test('project renderer enforces the configured MP4 output byte limit',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rim-distributed-output-limit-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ffmpeg=join(root,'fake-ffmpeg.sh');
  await writeFile(ffmpeg,'#!/bin/sh\nfor arg do output="$arg"; done\nprintf "output-is-too-large" > "$output"\n');
  await chmod(ffmpeg,0o700);
  const ownerId='11111111-1111-4111-8111-111111111111';
  const project={format:'rimanim',schemaVersion:1,id:'project-1',name:'Output cap',createdAt:'2026-12-08T00:00:00.000Z',updatedAt:'2026-12-08T00:00:00.000Z',settings:{width:320,height:180,fps:24},characters:[],scenes:[{id:'scene-1',name:'Scene',durationFrames:1,background:'#ffffff',layers:[],characters:[]}]};
  const sourceProjectRaw=JSON.stringify(project);
  const payload={renderMode:'project',ownerId,projectId:'project-1',sceneId:'scene-1',projectSha256:createHash('sha256').update(sourceProjectRaw,'utf8').digest('hex'),sourceProjectRaw,outputPrefix:ownerId+'/project-1/scene-1/renders',width:320,height:180,fps:24,frameCount:1};
  let uploads=0;
  await assert.rejects(renderStoredFrames(payload,{job:{id:'33333333-3333-4333-8333-333333333333',lease_token:'55555555-5555-4555-8555-555555555555'},heartbeat:async()=>{},signal:new AbortController().signal},{storage:{bucket:'rim-render-artifacts',uploadFile:async()=>{uploads+=1;}},ffmpegPath:ffmpeg,tempRoot:root,limits:{maxOutputBytes:8}}),/Encoded MP4 exceeds the configured output size limit/);
  assert.equal(uploads,0,'oversized output must never be published to Storage');
});
