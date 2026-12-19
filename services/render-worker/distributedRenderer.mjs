import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildFfmpegArgs, validateRenderJob } from './server.mjs';
import { renderSceneFramePng } from '../mcp-server/headlessRenderer.mjs';
import { projectSchema } from '../../src/core/projectSchema.mjs';
import { renderSceneAudioWavNode } from '../../src/audio/audioExportNode.mjs';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LIMITS={maxWidth:3840,maxHeight:2160,maxFps:60,maxFrames:10800,maxFrameBytes:12*1024*1024,maxAudioBytes:64*1024*1024,maxJobBytes:2*1024*1024*1024,maxOutputBytes:2*1024*1024*1024,renderTimeoutMs:30*60*1000,abortGraceMs:10_000};
function safePrefix(value,ownerId,label) {
  if(typeof value!=='string'||value.length>700||!value.startsWith(ownerId+'/')||value.includes('\\')||value.split('/').some(part=>!part||part==='.'||part==='..'||!/^[A-Za-z0-9._-]{1,120}$/.test(part))) throw new TypeError(label+" must be a normalized path inside the owner's storage namespace");
  return value;
}
function pngDimensions(bytes) {
  const data=Buffer.from(bytes);
  if(data.length<24||!data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||data.readUInt32BE(8)!==13||data.toString('ascii',12,16)!=='IHDR') return null;
  return {width:data.readUInt32BE(16),height:data.readUInt32BE(20)};
}
async function hashFile(path) {
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export function attachAbortEscalation(child,signal,graceMs=10_000) {
  if(!child||typeof child.kill!=='function') throw new TypeError('A child process with kill() is required');
  if(!Number.isInteger(graceMs)||graceMs<100||graceMs>60_000) throw new RangeError('graceMs must be 100..60000 ms');
  let killTimer=null,disposed=false;
  const clearEscalation=()=>{
    if(killTimer!==null) clearTimeout(killTimer);
    killTimer=null;
  };
  const dispose=()=>{
    if(disposed) return;
    disposed=true;
    clearEscalation();
    signal?.removeEventListener('abort',abort);
    child.removeListener?.('close',onClose);
  };
  const onClose=()=>dispose();
  const abort=()=>{
    if(disposed) return;
    child.kill('SIGTERM');
    if(killTimer===null) killTimer=setTimeout(()=>{
      killTimer=null;
      if(!disposed&&(child.exitCode??null)===null&&(child.signalCode??null)===null) child.kill('SIGKILL');
    },graceMs);
  };
  child.once?.('close',onClose);
  if(signal?.aborted) abort();
  else signal?.addEventListener('abort',abort,{once:true});
  return dispose;
}

async function encode(ffmpegPath,job,inputPattern,outputPath,signal,timeoutMs,abortGraceMs=10_000) {
  if(signal?.aborted) throw signal.reason??new Error('Distributed render was cancelled');
  const child=spawn(ffmpegPath,buildFfmpegArgs(job,inputPattern,outputPath),{stdio:['ignore','ignore','pipe']});
  let stderr='';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-6000);});
  const releaseAbort=attachAbortEscalation(child,signal,abortGraceMs);
  const timeout=setTimeout(()=>child.kill('SIGKILL'),timeoutMs);
  try {
    const result=await new Promise((resolvePromise,reject)=> {
      child.once('error',reject);
      child.once('close',(code,signalName)=>resolvePromise({code,signalName}));
    });
    if(signal?.aborted) throw signal.reason??new Error('Distributed render was cancelled');
    if(result.code!==0) throw new Error(stderr.trim()||'FFmpeg exited with code '+result.code+(result.signalName?' ('+result.signalName+')':''));
  } finally {
    clearTimeout(timeout);
    releaseAbort();
  }
}

/** Download immutable source frames, validate them, encode one MP4 and upload its checksum-addressed result. */
export async function renderStoredFrames(payload,{job,heartbeat,signal},{storage,ffmpegPath='ffmpeg',tempRoot=join(tmpdir(),'rim-distributed-render'),limits={}}) {
  const config={...DEFAULT_LIMITS,...limits};
  const maxOutputBytes=config.maxOutputBytes;
  if(!Number.isSafeInteger(maxOutputBytes)||maxOutputBytes<1) throw new TypeError('Invalid output byte limit');
  if(!payload||typeof payload!=='object'||!UUID.test(payload.ownerId??'')) throw new TypeError('Distributed render payload requires a valid ownerId');
  if(typeof payload.projectId!=='string'||!payload.projectId||payload.projectId.length>120||typeof payload.sceneId!=='string'||!payload.sceneId||payload.sceneId.length>120) throw new TypeError('Invalid project or scene identifier');
  const renderMode=payload.renderMode??'frames';
  if(!['frames','project'].includes(renderMode)) throw new TypeError('Unsupported distributed render mode');
  const inputPrefix=renderMode==='frames'?safePrefix(payload.inputPrefix,payload.ownerId,'inputPrefix'):null;
  const outputPrefix=safePrefix(payload.outputPrefix,payload.ownerId,'outputPrefix');
  if(inputPrefix&&inputPrefix===outputPrefix) throw new TypeError('Render input and output prefixes must be different');
  const expectedPrefix=payload.ownerId+'/'+payload.projectId+'/'+payload.sceneId+'/';
  if((inputPrefix&&!inputPrefix.startsWith(expectedPrefix))||!outputPrefix.startsWith(expectedPrefix)) throw new TypeError('Render paths must belong to the declared project and scene');
  const safeSegment=value=>typeof value==='string'&&/^[A-Za-z0-9._-]{1,120}$/.test(value)&&!value.includes('..');
  if(!safeSegment(payload.projectId)||!safeSegment(payload.sceneId)||!job||!UUID.test(job.id??'')) throw new TypeError('Invalid project, scene or render job identity');
  const render=validateRenderJob(payload,config);
  let sourceProject=null,sourceScene=null;
  if(renderMode==='project') {
    if(typeof payload.sourceProjectRaw!=='string'||Buffer.byteLength(payload.sourceProjectRaw,'utf8')>5*1024*1024) throw new TypeError('Project render requires a bounded immutable source project snapshot');
    const sourceDigest=createHash('sha256').update(payload.sourceProjectRaw,'utf8').digest('hex');
    if(sourceDigest!==payload.projectSha256) throw new TypeError('Immutable source project SHA-256 does not match the queued revision');
    let sourceValue;
    try { sourceValue=JSON.parse(payload.sourceProjectRaw); } catch { throw new TypeError('Immutable source project snapshot is not valid JSON'); }
    const parsed=projectSchema.safeParse(sourceValue);
    if(!parsed.success) throw new TypeError('Source project failed schema validation: '+parsed.error.issues.slice(0,5).map(issue=>issue.path.join('.')+': '+issue.message).join('; '));
    sourceProject=parsed.data;
    sourceScene=sourceProject.scenes.find(item=>item.id===payload.sceneId);
    if(sourceProject.id!==payload.projectId||!sourceScene) throw new TypeError('Source project or scene identity does not match the render job');
    if(sourceProject.settings.width!==render.width||sourceProject.settings.height!==render.height||sourceProject.settings.fps!==render.fps||sourceScene.durationFrames!==render.frameCount) throw new TypeError('Render profile does not match the immutable source project snapshot');
    if(typeof payload.projectSha256!=='string'||!/^[0-9a-f]{64}$/.test(payload.projectSha256)) throw new TypeError('Project render requires a verified source revision SHA-256');
  }
  if(job.lease_token!==undefined&&!UUID.test(job.lease_token)) throw new TypeError('Invalid render lease token');
  const attemptToken=job.lease_token??job.id;
  const directory=join(resolve(tempRoot),job.id+'-'+attemptToken);
  await mkdir(directory,{recursive:true,mode:0o700});
  const inputPattern=join(directory,'frame-%06d.png'), outputTemp=join(directory,'output.tmp.mp4'), outputPath=join(directory,'output.mp4');
  let totalBytes=0,uploadedObjectPath=null;
  try {
    for(let frame=1;frame<=render.frameCount;frame++) {
      if(signal?.aborted) throw signal.reason??new Error('Distributed render was cancelled');
      const name='frame-'+String(frame).padStart(6,'0')+'.png';
      const bytes=renderMode==='project'
        ? renderSceneFramePng(sourceProject,sourceScene,frame).png
        : await storage.downloadObject(inputPrefix+'/'+name,{signal,maxBytes:config.maxFrameBytes});
      if(!(bytes instanceof Uint8Array)||bytes.byteLength<24||bytes.byteLength>config.maxFrameBytes) throw new Error('Rendered/source frame '+frame+' is missing or exceeds its byte limit');
      const dimensions=pngDimensions(bytes);
      if(!dimensions||dimensions.width!==render.width||dimensions.height!==render.height) throw new Error('Source frame '+frame+' has an invalid PNG header or dimensions');
      totalBytes+=bytes.byteLength;
      if(totalBytes>config.maxJobBytes) throw new Error('Distributed render source frames exceed the job byte limit');
      await writeFile(join(directory,name),bytes,{flag:'wx',mode:0o600});
      if(renderMode==='project'||frame%4===0||frame===render.frameCount) await heartbeat(Math.min(55,Math.round(frame/render.frameCount*55)));
    }
    let audioInfo=null;
    if(renderMode==='project') {
      const audioWav=renderSceneAudioWavNode(sourceProject,sourceScene.id);
      if(audioWav) {
        if(audioWav.byteLength>config.maxAudioBytes) throw new Error('Scene audio mix exceeds the render worker 64 MiB WAV quota');
        totalBytes+=audioWav.byteLength;
        if(totalBytes>config.maxJobBytes) throw new Error('Distributed render source frames and audio exceed the job byte limit');
        await writeFile(join(directory,'audio.wav'),audioWav,{flag:'wx',mode:0o600});
        audioInfo={bytes:audioWav.byteLength,durationSeconds:(audioWav.byteLength-44)/(44100*4)};
      }
    }
    const jobConfig={...render,hasAudio:Boolean(audioInfo),maxOutputBytes};
    if(!Number.isInteger(config.abortGraceMs)||config.abortGraceMs<100||config.abortGraceMs>60_000) throw new RangeError('abortGraceMs must be 100..60000 ms');
    await encode(ffmpegPath,jobConfig,inputPattern,outputTemp,signal,config.renderTimeoutMs,config.abortGraceMs);
    await rename(outputTemp,outputPath);
    const outputInfo=await stat(outputPath);
    if(outputInfo.size<1||outputInfo.size>maxOutputBytes) throw new Error('Encoded MP4 exceeds the configured output size limit');
    const sha256=await hashFile(outputPath);
    const objectPath=outputPrefix+'/'+job.id+'-'+attemptToken+'.mp4';
    await storage.uploadFile(objectPath,outputPath,{contentType:'video/mp4',signal,maxBytes:maxOutputBytes});
    uploadedObjectPath=objectPath;
    await heartbeat(99);
    return {bucket:storage.bucket,path:objectPath,bytes:outputInfo.size,sha256,width:render.width,height:render.height,fps:render.fps,frameCount:render.frameCount,audioIncluded:Boolean(audioInfo),audioFormat:audioInfo?'pcm_s16le_stereo_44100':null,audioCodec:audioInfo?'aac':null,audioBytes:audioInfo?.bytes??0,audioDurationSeconds:audioInfo?.durationSeconds??0};
  } catch(error) {
    if(uploadedObjectPath&&typeof storage.deleteObjects==='function') {
      try { await storage.deleteObjects([uploadedObjectPath]); }
      catch(cleanupError) {
        if(error&&typeof error==='object') { error.artifactPath=uploadedObjectPath; error.artifactCleanupError=cleanupError instanceof Error?cleanupError.message:String(cleanupError); }
      }
    }
    throw error;
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
}

/** Remove the exact source-frame objects only after the queue has durably accepted success. */
export async function cleanupStoredFrames(payload,storage) {
  if(!payload||typeof payload!=='object'||!UUID.test(payload.ownerId??'')) throw new TypeError('Source-frame cleanup requires a valid ownerId');
  const safeSegment=value=>typeof value==='string'&&/^[A-Za-z0-9._-]{1,120}$/.test(value)&&!value.includes('..');
  if(!safeSegment(payload.projectId)||!safeSegment(payload.sceneId)) throw new TypeError('Source-frame cleanup requires valid project and scene identifiers');
  const render=validateRenderJob(payload,DEFAULT_LIMITS);
  if(payload.renderMode==='project') return {deleted:0,skipped:true,reason:'Project snapshot renders do not create source-frame storage objects'};
  if(!storage||typeof storage.deleteObjects!=='function') throw new TypeError('Storage adapter does not support safe object deletion');
  const inputPrefix=safePrefix(payload.inputPrefix,payload.ownerId,'inputPrefix');
  const expectedPrefix=payload.ownerId+'/'+payload.projectId+'/'+payload.sceneId+'/';
  if(!inputPrefix.startsWith(expectedPrefix)) throw new TypeError('Source-frame cleanup path does not belong to the declared project and scene');
  const paths=Array.from({length:render.frameCount},(_,index)=>inputPrefix+'/frame-'+String(index+1).padStart(6,'0')+'.png');
  return storage.deleteObjects(paths);
}

/** Recover terminal jobs whose source frames survived a worker crash or a failed cleanup request. */
export async function cleanupTerminalSourceFrames(queue,storage,{limit=50,onError=()=>{}}={}) {
  if(!queue||typeof queue.listPendingSourceFrameCleanup!=='function'||typeof queue.markSourceFramesCleaned!=='function') throw new TypeError('Queue does not support terminal cleanup recovery');
  if(!Number.isInteger(limit)||limit<1||limit>200) throw new TypeError('Cleanup recovery limit must be 1..200');
  const rows=await queue.listPendingSourceFrameCleanup({limit});
  if(!Array.isArray(rows)) throw new TypeError('Queue returned an invalid cleanup candidate list');
  let cleaned=0,deferred=0;
  for(const row of rows) {
    try {
      if(!row||!UUID.test(row.id??'')||!['succeeded','failed','cancelled'].includes(row.status)) throw new TypeError('Invalid terminal cleanup candidate');
      if(!row.payload||row.project_id!==row.payload.projectId||row.scene_id!==row.payload.sceneId) throw new TypeError('Terminal cleanup row and payload project/scene identities do not match');
      const result=await cleanupStoredFrames(row.payload,storage);
      const marked=await queue.markSourceFramesCleaned(row.id);
      if(!marked) throw new Error('Cleanup succeeded but terminal job marker was not persisted; safe retry is required');
      cleaned+=result.deleted;
    } catch(error) {
      deferred+=1;
      try { onError(error,row); } catch { /* Diagnostics cannot stop cleanup of other terminal jobs. */ }
    }
  }
  return {candidates:rows.length,cleanedFrames:cleaned,deferred};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const supabaseUrl=process.env.SUPABASE_URL, serviceRoleKey=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if(!supabaseUrl||!serviceRoleKey||serviceRoleKey.length<32) {
    process.stderr.write('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for distributed rendering\n');
    process.exit(1);
  }
  const {SupabaseRenderQueue,runDistributedRenderPool}=await import('./distributedQueue.mjs');
  const {createSupabaseObjectStorage}=await import('./supabaseObjectStorage.mjs');
  const queue=new SupabaseRenderQueue({url:supabaseUrl,serviceRoleKey,workerId:process.env.RIM_DISTRIBUTED_WORKER_ID,leaseSeconds:Number(process.env.RIM_RENDER_LEASE_SECONDS??90)});
  const storage=createSupabaseObjectStorage({supabaseUrl,serviceRoleKey,bucket:process.env.RIM_RENDER_ARTIFACT_BUCKET??'rim-render-artifacts'});
  const healthPort=Number(process.env.RIM_WORKER_HEALTH_PORT??8789);
  if(!Number.isInteger(healthPort)||healthPort<1024||healthPort>65535) throw new RangeError('RIM_WORKER_HEALTH_PORT must be 1024..65535');
  const healthServer=createServer((request,response)=>{
    if(request.method!=='GET'||request.url!=='/healthz') { response.writeHead(404,{'cache-control':'no-store'}); return response.end(); }
    const body=JSON.stringify({status:'ok',service:'rim-distributed-render-worker',workerId:queue.workerId});
    response.writeHead(200,{'content-type':'application/json; charset=utf-8','content-length':Buffer.byteLength(body),'cache-control':'no-store'});
    response.end(body);
  });
  await new Promise((resolveListen,rejectListen)=>{ healthServer.once('error',rejectListen); healthServer.listen(healthPort,'0.0.0.0',resolveListen); });
  const controller=new AbortController();
  process.once('SIGINT',()=>controller.abort(new Error('SIGINT')));
  process.once('SIGTERM',()=>controller.abort(new Error('SIGTERM')));
  const concurrency=Number(process.env.RIM_DISTRIBUTED_CONCURRENCY??1);
  const maxRuntimeMs=Number(process.env.RIM_DISTRIBUTED_MAX_RUNTIME_MS??0);
  if(maxRuntimeMs!==0&&(!Number.isSafeInteger(maxRuntimeMs)||maxRuntimeMs<60_000||maxRuntimeMs>55*60_000)) throw new RangeError('RIM_DISTRIBUTED_MAX_RUNTIME_MS must be 60,000..3,300,000 ms');
  const idleTimeoutMs=Number(process.env.RIM_DISTRIBUTED_IDLE_TIMEOUT_MS??0);
  if(!Number.isSafeInteger(idleTimeoutMs)||idleTimeoutMs<0||idleTimeoutMs>3600000||(idleTimeoutMs>0&&idleTimeoutMs<1000)) throw new RangeError('RIM_DISTRIBUTED_IDLE_TIMEOUT_MS must be 0 (disabled) or 1,000..3,600,000 ms');
  process.stdout.write('RIM distributed render worker '+queue.workerId+' starting with concurrency '+concurrency+(maxRuntimeMs?' for '+Math.round(maxRuntimeMs/60000)+' minutes':'')+(idleTimeoutMs?' with '+Math.round(idleTimeoutMs/1000)+'s idle shutdown':'')+'\\n');
  const runtimeTimer=maxRuntimeMs?setTimeout(()=>controller.abort(new Error('Configured worker runtime reached; active job will be released for lease recovery')),maxRuntimeMs):null;
  try {
    const onError=error=>process.stderr.write('distributed worker: '+(error instanceof Error?error.message:String(error))+'\\n');
    const cleanupAndMark=async job=>{
      const cleanup=await cleanupStoredFrames(job.payload,storage);
      if(!await queue.markSourceFramesCleaned(job.id)) throw new Error('Source frames were removed but cleanup marker could not be persisted');
      return cleanup;
    };
    const recovery=await cleanupTerminalSourceFrames(queue,storage,{limit:50,onError:error=>onError(new Error('terminal source-frame cleanup deferred: '+(error instanceof Error?error.message:String(error))))});
    process.stdout.write('terminal source-frame recovery: '+recovery.candidates+' candidates, '+recovery.cleanedFrames+' deleted, '+recovery.deferred+' deferred\\n');
    await runDistributedRenderPool({
      queue,concurrency,idleTimeoutMs,signal:controller.signal,
      handler:(payload,context)=>renderStoredFrames(payload,context,{storage,ffmpegPath:process.env.FFMPEG_PATH??'ffmpeg',tempRoot:process.env.RIM_DISTRIBUTED_TMP??join(tmpdir(),'rim-distributed-render')}),
      onError,
      onFinished:async job=>{
        try {
          const cleanup=await cleanupAndMark(job);
          process.stdout.write('render '+job.id+' succeeded; deleted '+cleanup.deleted+' temporary source frames\\n');
        } catch(error) {
          process.stderr.write('render '+job.id+' succeeded but source-frame cleanup failed; private source frames were retained: '+(error instanceof Error?error.message:String(error))+'\\n');
        }
      },
      onFailed:async (job,error,result)=>{
        try {
          const ownerId=job.payload?.ownerId;
          if(!UUID.test(ownerId??'')) return;
          const current=await queue.get(job.id,ownerId);
          const orphanPath=result?.path??error?.artifactPath;
          const expectedOutputPrefix=job.payload?.outputPrefix+'/';
          if(current.status!=='succeeded'&&typeof orphanPath==='string'&&typeof job.payload?.outputPrefix==='string'&&orphanPath.startsWith(expectedOutputPrefix)) {
            try {
              const removed=await storage.deleteObjects([orphanPath]);
              process.stdout.write('render '+job.id+' discarded uncommitted attempt artifact ('+removed.deleted+' object)\\n');
            } catch(cleanupError) {
              process.stderr.write('render '+job.id+' orphan artifact cleanup deferred: '+(cleanupError instanceof Error?cleanupError.message:String(cleanupError))+'\\n');
            }
          }
          if(!['failed','cancelled'].includes(current.status)) return;
          const cleanup=await cleanupAndMark(job);
          process.stdout.write('render '+job.id+' became '+current.status+'; deleted '+cleanup.deleted+' temporary source frames\\n');
        } catch(error) {
          process.stderr.write('render '+job.id+' terminal cleanup deferred; source frames retained: '+(error instanceof Error?error.message:String(error))+'\\n');
        }
      },
    });
  } finally {
    if(runtimeTimer) clearTimeout(runtimeTimer);
    await new Promise(resolveClose=>healthServer.close(resolveClose));
  }
}
