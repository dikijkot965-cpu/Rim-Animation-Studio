import { buildAssetRecord, publicAssetMetadata, MAX_PROJECT_ASSETS } from './_shared/src/core/assetPipeline.mjs';
import { parsePcm16WavBase64 } from './_shared/src/audio/pcmWav.mjs';
import { buildVoiceDuckingAutomation } from './_shared/src/audio/audioDucking.mjs';

const SHA256 = /^[0-9a-f]{64}$/;
const MAX_PIPER_WAV_BYTES = 2 * 1024 * 1024;
const DEFAULT_PIPER_VOICE = 'ru_RU-ruslan-medium';
const PIPER_VOICES = ['ru_RU-ruslan-medium','ru_RU-irina-medium','ru_RU-dmitri-medium','ru_RU-denis-medium'];
function readEnv(name) {
  try { return globalThis.Deno?.env?.get(name); }
  catch { return undefined; }
}
function getRenderWorkerConfig(options = {}) {
  return {
    url: options.renderWorkerUrl ?? readEnv('STUDIO_RENDER_WORKER_URL') ?? readEnv('RIM_RENDER_WORKER_URL') ?? '',
    token: options.renderWorkerToken ?? readEnv('STUDIO_RENDER_WORKER_TOKEN') ?? readEnv('RIM_RENDER_TOKEN') ?? '',
  };
}
async function readBoundedWav(response) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_PIPER_WAV_BYTES) throw new RangeError('Piper WAV exceeds the 2 MiB limit');
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength < 44 || bytes.byteLength > MAX_PIPER_WAV_BYTES) throw new RangeError('Piper returned an invalid or oversized WAV');
    return bytes;
  }
  const reader = response.body.getReader(), chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PIPER_WAV_BYTES) {
        await reader.cancel();
        throw new RangeError('Piper WAV exceeds the 2 MiB limit');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock?.(); }
  if (total < 44) throw new TypeError('Piper returned an incomplete WAV artifact');
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
function encodeBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary);
}
const CLIP_PATCH_FIELDS = new Set(['startFrame','durationFrames','sourceStartFrame','trackId','gain','pan','muted','fadeInFrames','fadeOutFrames']);
const TRACK_PATCH_FIELDS = new Set(['name','gain','pan','muted','solo','gainAutomation','panAutomation','effects']);

const projectArgs = {
  name: { type: 'string' },
  sceneId: { type: 'string' },
  expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
};
const clipPatch = { type: 'object', additionalProperties: true };
const tool = (name, description, properties, required) => ({
  name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export const AUDIO_MCP_TOOLS = [
  tool('studio_audio_voiceover_status',
    'Report the real voiceover runtime boundary: four Russian Piper profiles are synthesized locally in the browser; MCP can attach generated WAV and manage its complete timeline but cannot invoke browser inference.',
    {}, []),
  tool('studio_audio_synthesize_voiceover',
    'Synthesize Russian Piper speech on the authenticated server-side Render Worker, validate its PCM16 WAV response, then atomically create the audio asset and timeline clip without a client base64 payload.',
    { ...projectArgs, assetName: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 1200 }, voiceId: { type: 'string', enum: PIPER_VOICES }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, trackId: { type: 'string' }, gain: { type: 'number', minimum: 0, maximum: 2 }, instanceId: { type: 'string' }, autoLipSync: { type: 'boolean' } },
    ['name','sceneId','expectedSha256','text','startFrame']),
  tool('studio_audio_create_dialogue_block',
    'Atomically attach a PCM16 WAV dialogue asset and timeline clip, optionally authoring estimated transcript-guided viseme keys linked to that clip. WAV duration is inferred when durationFrames is omitted; this tool does not synthesize speech.',
    { ...projectArgs, assetName: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 1200 }, voiceId: { type: 'string', enum: ['ru_RU-ruslan-medium','ru_RU-irina-medium','ru_RU-dmitri-medium','ru_RU-denis-medium'] }, wavBase64: { type: 'string', minLength: 60, maxLength: 2796204 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, trackId: { type: 'string' }, gain: { type: 'number', minimum: 0, maximum: 2 }, instanceId: { type: 'string' }, autoLipSync: { type: 'boolean' } },
    ['name','sceneId','expectedSha256','text','wavBase64','startFrame']),
  tool('studio_audio_generate_ducking',
    'Generate deterministic dialogue-driven gain automation for a music bus. Speech clips are unioned and bounded attack/release ramps are written as absolute linear gain keys. Existing automation is preserved unless replacement is explicitly confirmed.',
    { ...projectArgs, voiceTrackId: { type: 'string' }, targetTrackId: { type: 'string' }, duckDb: { type: 'number', minimum: -36, maximum: -3 }, attackFrames: { type: 'integer', minimum: 1, maximum: 120 }, releaseFrames: { type: 'integer', minimum: 1, maximum: 240 }, replaceExisting: { type: 'boolean' } },
    ['name','sceneId','expectedSha256','voiceTrackId','targetTrackId']),
  tool('studio_audio_read_lipsync',
    'Read aligned viseme keyframes for one character instance. Each keyframe remains active until the next keyframe; the server renderer evaluates the track per frame.',
    { name: { type: 'string' }, sceneId: { type: 'string' }, instanceId: { type: 'string' } }, ['name','sceneId','instanceId']),
  tool('studio_audio_set_lipsync',
    'Write an aligned viseme track for one character instance. Supply frame-accurate viseme events derived from speech timing; each event remains active until the next. Empty visemes clears the track. Supports rest, closed, open, wide, round, teeth, fv and tongue mouth shapes.',
    { ...projectArgs, instanceId: { type: 'string' }, visemes: { type: 'array', maxItems: 1000, items: { type: 'object', properties: { frame: { type: 'integer', minimum: 1, maximum: 10800 }, viseme: { type: 'string', enum: ['rest','closed','open','wide','round','teeth','fv','tongue'] } }, required: ['frame','viseme'], additionalProperties: false } } },
    ['name','sceneId','expectedSha256','instanceId','visemes']),
  tool('studio_audio_align_lipsync_from_transcript',
    'Create an estimated transcript-guided viseme track from PCM16 WAV. Requires supplied Russian transcript. Uses audio activity detection to find speech regions and distributes grapheme-derived visemes over them. Not ASR and not phoneme-level forced alignment; inspect the result.',
    { ...projectArgs, instanceId:{type:'string'}, transcript:{type:'string',minLength:1,maxLength:1200}, wavBase64:{type:'string',minLength:60,maxLength:2796204}, startFrame:{type:'integer',minimum:1,maximum:10800} },
    ['name','sceneId','expectedSha256','instanceId','transcript','wavBase64','startFrame']),
  tool('studio_audio_read_timeline',
    'Read the complete scene audio timeline: WAV asset metadata, clip trims/fades/gain/pan, mixer routing, automation and per-track FX.',
    { name: { type: 'string' }, sceneId: { type: 'string' } }, ['name','sceneId']),
  tool('studio_audio_create_track',
    'Create one of up to 16 scene mixer buses.',
    { ...projectArgs, trackName: { type: 'string', minLength: 1, maxLength: 80 }, gain: { type: 'number', minimum: 0, maximum: 2 }, pan: { type: 'number', minimum: -1, maximum: 1 } },
    ['name','sceneId','expectedSha256','trackName']),
  tool('studio_audio_update_track',
    'Update mixer bus gain, pan, mute/solo, automation or bounded FX. Handler allowlists patch fields and the project schema validates every value.',
    { ...projectArgs, trackId: { type: 'string' }, patch: clipPatch },
    ['name','sceneId','expectedSha256','trackId','patch']),
  tool('studio_audio_delete_track',
    'Delete a mixer bus and detach its clips to the master bus without deleting audio or clip timing.',
    { ...projectArgs, trackId: { type: 'string' } },
    ['name','sceneId','expectedSha256','trackId']),
  tool('studio_audio_create_clip',
    'Place an existing WAV asset on the scene timeline with source trim, gain, pan, fades and optional mixer routing.',
    { ...projectArgs, assetId: { type: 'string' }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, sourceStartFrame: { type: 'integer', minimum: 1, maximum: 10800 }, trackId: { type: 'string' }, gain: { type: 'number', minimum: 0, maximum: 2 }, pan: { type: 'number', minimum: -1, maximum: 1 }, muted: { type: 'boolean' }, fadeInFrames: { type: 'integer', minimum: 0, maximum: 10800 }, fadeOutFrames: { type: 'integer', minimum: 0, maximum: 10800 } },
    ['name','sceneId','expectedSha256','assetId','startFrame','durationFrames']),
  tool('studio_audio_update_clip',
    'Move, trim, route or adjust one audio clip. Handler allowlists patch fields and the project schema validates bounds.',
    { ...projectArgs, clipId: { type: 'string' }, patch: clipPatch },
    ['name','sceneId','expectedSha256','clipId','patch']),
  tool('studio_audio_delete_clip',
    'Remove one audio timeline clip while preserving its reusable project WAV asset.',
    { ...projectArgs, clipId: { type: 'string' } },
    ['name','sceneId','expectedSha256','clipId']),
  tool('studio_audio_batch_update_clips',
    'Apply up to 128 clip patches atomically in one project revision; duplicate IDs are rejected.',
    { ...projectArgs, updates: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'object', properties: { clipId: { type: 'string' }, patch: clipPatch }, required: ['clipId','patch'], additionalProperties: false } } },
    ['name','sceneId','expectedSha256','updates']),
  tool('studio_audio_attach_voiceover',
    'Atomically import an already-generated PCM16 WAV from Studio Piper or an external voice provider and place it on the timeline. MCP does not run browser TTS inference.',
    { ...projectArgs, assetName: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 1200 }, voiceId: { type: 'string', enum: ['ru_RU-ruslan-medium','ru_RU-irina-medium','ru_RU-dmitri-medium','ru_RU-denis-medium'] }, wavBase64: { type: 'string', minLength: 60, maxLength: 2796204 }, startFrame: { type: 'integer', minimum: 1, maximum: 10800 }, durationFrames: { type: 'integer', minimum: 1, maximum: 10800 }, trackId: { type: 'string' }, gain: { type: 'number', minimum: 0, maximum: 2 } },
    ['name','sceneId','expectedSha256','assetName','text','wavBase64','startFrame']),
];

function wavDurationFrames(dataBase64, fps) {
  const wav = parsePcm16WavBase64(dataBase64);
  return Math.max(1, Math.ceil(wav.durationSeconds * fps));
}


function decodeWavPcm16(base64) {
 const wav = parsePcm16WavBase64(base64);
 return { v:wav.view, off:wav.dataOffset, size:wav.dataBytes, ch:wav.channels, rate:wav.sampleRate, duration:wav.durationSeconds };
}
function getSpeechRegions(w){
 const win=Math.max(80,Math.floor(w.rate*.02)),count=Math.ceil(w.size/(w.ch*2*win)),vals=[];let peak=0;
 for(let k=0;k<count;k++){let sum=0,n=0;for(let i=k*win;i<Math.min((k+1)*win,w.size/(w.ch*2));i++)for(let c=0;c<w.ch;c++){const x=w.v.getInt16(w.off+(i*w.ch+c)*2,true)/32768;sum+=x*x;n++}const rms=Math.sqrt(sum/Math.max(1,n));vals.push(rms);peak=Math.max(peak,rms)}
 const th=Math.max(.008,peak*.16),regions=[];let st=-1;
 for(let i=0;i<vals.length;i++){if(vals[i]>=th&&st<0)st=i;if((vals[i]<th||i===vals.length-1)&&st>=0){const en=i; if(en-st>=3){const a=st*win/w.rate,z=Math.min(w.duration,en*win/w.rate);const last=regions.at(-1);if(last&&a-last[1]<.12)last[1]=z;else regions.push([a,z])}st=-1}}
 return {regions,peak};
}
function russianVisemes(transcript){
 const words=transcript.toLocaleLowerCase('ru-RU').replace(/[^а-яё\s-]/g,' ').trim().split(/[\s-]+/).filter(Boolean);
 if(!words.length)throw new Error('Transcript has no Russian words');
 const map={а:'open',я:'open',о:'round',ё:'round',у:'round',ю:'round',э:'wide',е:'wide',ы:'wide',и:'wide',м:'closed',б:'closed',п:'closed',ф:'fv',в:'fv',т:'teeth',д:'teeth',с:'teeth',з:'teeth',ц:'teeth',ш:'round',щ:'round',ж:'round',ч:'round',н:'teeth',л:'wide',р:'open',к:'open',г:'open',х:'open',й:'wide'};
 return words.map(word=>({word,weight:Math.max(1,[...word].length),v:[...word].map(c=>map[c]).filter(Boolean)}));
}
export function estimateVisemes(words, regions, duration, fps, start) {
  if (!Array.isArray(words) || !words.length || !Number.isFinite(duration) || duration <= 0 ||
      !Number.isInteger(fps) || fps < 1 || fps > 120 || !Number.isInteger(start) || start < 1) {
    throw new TypeError('Invalid transcript viseme estimation input');
  }
  const normalizedRegions = (Array.isArray(regions) ? regions : [])
    .filter(region => Array.isArray(region) && Number.isFinite(region[0]) && Number.isFinite(region[1]) &&
      region[0] >= 0 && region[1] > region[0] && region[0] < duration)
    .map(([a, z]) => [Math.max(0, a), Math.min(duration, z)])
    .filter(([a, z]) => z > a)
    .sort((a, b) => a[0] - b[0]);
  const active = normalizedRegions.length ? normalizedRegions : [[0, duration]];
  const activeDuration = active.reduce((sum, [a, z]) => sum + z - a, 0);
  const totalWeight = words.reduce((sum, word) => sum + Math.max(1, Number(word?.weight) || 1), 0);
  const events = [{ frame: start, viseme: 'rest' }];
  const activeTimeToSeconds = offset => {
    let remaining = Math.max(0, Math.min(activeDuration, offset));
    for (const [a, z] of active) {
      const span = z - a;
      if (remaining <= span) return a + remaining;
      remaining -= span;
    }
    return active.at(-1)[1];
  };
  let consumedWeight = 0;
  for (const word of words) {
    const weight = Math.max(1, Number(word?.weight) || 1);
    const wordStart = activeDuration * consumedWeight / totalWeight;
    const wordEnd = activeDuration * (consumedWeight + weight) / totalWeight;
    const visemes = Array.isArray(word?.v) ? word.v.filter(value =>
      ['rest','closed','open','wide','round','teeth','fv','tongue'].includes(value)) : [];
    const shapes = visemes.length ? visemes : ['rest'];
    for (let index = 0; index < shapes.length; index += 1) {
      const fraction = index / shapes.length;
      const seconds = activeTimeToSeconds(wordStart + (wordEnd - wordStart) * fraction);
      events.push({ frame: start + Math.round(seconds * fps), viseme: shapes[index] });
    }
    consumedWeight += weight;
  }
  for (const [, end] of active) {
    events.push({ frame: start + Math.round(end * fps), viseme: 'rest' });
  }
  const out = [];
  for (const event of events.sort((a, b) => a.frame - b.frame)) {
    const previous = out.at(-1);
    if (previous && previous.frame === event.frame) out[out.length - 1] = event;
    else if (!previous || previous.viseme !== event.viseme) out.push(event);
  }
  return limitVisemeEvents(out, 1000);
}

/**
 * Keep the entire speech interval represented when the project keyframe budget
 * is reached. Silence boundaries are structural; preserve them before sampling
 * interior mouth-shape changes, and always retain the terminal rest key.
 */
function limitVisemeEvents(events, limit) {
  if (events.length <= limit) return events;
  const mandatory = new Set([0, events.length - 1]);
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].viseme === 'rest') mandatory.add(index);
  }
  const required = [...mandatory].sort((a, b) => a - b);
  if (required.length >= limit) {
    const selected = new Set([required[0], required[required.length - 1]]);
    const slots = limit - selected.size;
    for (let index = 1; index <= slots; index += 1) {
      selected.add(required[Math.round(index * (required.length - 1) / (slots + 1))]);
    }
    return [...selected].sort((a, b) => a - b).map(index => events[index]);
  }
  const selected = new Set(required);
  const candidates = [];
  for (let index = 0; index < events.length; index += 1) {
    if (!mandatory.has(index)) candidates.push(index);
  }
  const slots = Math.min(limit - selected.size, candidates.length);
  for (let index = 0; index < slots; index += 1) {
    selected.add(candidates[Math.round(index * (candidates.length - 1) / Math.max(1, slots - 1))]);
  }
  return [...selected].sort((a, b) => a - b).map(index => events[index]);
}


function requireScene(project, sceneId) {
  const scene = project.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  return scene;
}

export async function dispatchAudioTool(client, userId, name, args, options = {}) {
  const { currentProject, mutateProject } = options;
  if (name === 'studio_audio_synthesize_voiceover') {
    const { url, token } = getRenderWorkerConfig(options);
    if (!url || !token) throw new Error('Remote server-side Piper is not configured; set STUDIO_RENDER_WORKER_URL and STUDIO_RENDER_WORKER_TOKEN in Supabase Function Secrets');
    let endpoint;
    try {
      const base = new URL(url);
      if (base.username || base.password || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost','127.0.0.1'].includes(base.hostname)))) throw new Error('Render Worker URL must use HTTPS');
      endpoint = new URL('/v1/tts', base.origin);
    } catch (error) {
      if (error instanceof TypeError) throw new Error('STUDIO_RENDER_WORKER_URL must be a valid HTTPS URL');
      throw error;
    }
    const voiceId = args.voiceId ?? DEFAULT_PIPER_VOICE;
    if (!PIPER_VOICES.includes(voiceId)) throw new TypeError('Unsupported Russian Piper voice profile');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    let wavBase64;
    try {
      const requestFetch = options.fetchImpl ?? globalThis.fetch;
      const response = await requestFetch(endpoint.toString(), {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'audio/wav' },
        body: JSON.stringify({ text: args.text, voiceId }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Render Worker Piper synthesis failed with HTTP ' + response.status);
      if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'audio/wav') throw new TypeError('Render Worker returned a non-WAV artifact');
      const wavBytes = await readBoundedWav(response);
      wavBase64 = encodeBase64(wavBytes);
      parsePcm16WavBase64(wavBase64);
    } catch (error) {
      throw new Error('Render Worker Piper request failed: ' + (error instanceof Error ? error.message : 'network or WAV validation error'));
    } finally { clearTimeout(timeout); }
    return await dispatchAudioTool(client, userId, 'studio_audio_create_dialogue_block', {
      ...args, voiceId, wavBase64, assetName: args.assetName ?? ('Voiceover - ' + args.text.slice(0, 64)),
    }, options);
  }
  if (name === 'studio_audio_voiceover_status') {
    const worker = getRenderWorkerConfig(options);
    const mcpCanSynthesize = Boolean(worker.url && worker.token);
    return {
      synthesis: mcpCanSynthesize ? 'browser-local + authenticated-render-worker' : 'browser-local', engine: 'Piper VITS + ONNX Runtime Web',
      voice: 'ru_RU-ruslan-medium', language: 'ru-RU',
      voices: [{ id: 'ru_RU-ruslan-medium', label: 'Руслан' }, { id: 'ru_RU-irina-medium', label: 'Ирина' }, { id: 'ru_RU-dmitri-medium', label: 'Дмитрий' }, { id: 'ru_RU-denis-medium', label: 'Денис' }],
      firstUseRequiresNetwork: true, cachedUseOffline: true,
      maxTextCharacters: 1200, maxEmbeddedWavBytes: 2 * 1024 * 1024,
      mcpCanSynthesize, serverSideSynthesis: mcpCanSynthesize ? { engine: 'Piper TTS', transport: 'authenticated-render-worker', maxTextCharacters: 1200, maxWavBytes: MAX_PIPER_WAV_BYTES } : null, mcpCanImportGeneratedWav: true, mcpCanGenerateDucking: true, duckingMode: 'dialogue-clip-timeline-automation', lipSyncAuthoring: true, lipSyncMode: 'transcript-guided-energy-assisted-estimate', automaticForcedAlignment: false, automaticPhonemeRecognition: false, transcriptGuidedAlignment: true,
      serverMp4AudioMix: { available: true, inputMimeType: 'audio/wav', maxDurationSeconds: 300, controls: ['clip-gain','track-gain','pan','mute','solo','gain-automation','pan-automation','fade-in','fade-out'], advancedTrackEffects: 'browser-only' },
      note: 'TTS inference remains local to the Studio browser. When STUDIO_RENDER_WORKER_URL and STUDIO_RENDER_WORKER_TOKEN are configured, MCP can additionally synthesize and attach WAV directly through the authenticated Render Worker; otherwise use browser Piper and WAV attachment. MCP can also generate dialogue-driven music ducking, manage the audio mixer and author frame-aligned viseme tracks. Transcript-guided energy-assisted viseme estimation is available through studio_audio_align_lipsync_from_transcript; automatic speech recognition and phoneme-level forced alignment are not included.',
    };
  }
  if (name === 'studio_audio_create_dialogue_block') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const voiceId = args.voiceId ?? null;
      const wav = decodeWavPcm16(args.wavBase64);
      const durationFrames = args.durationFrames ?? wavDurationFrames(args.wavBase64, project.settings.fps);
      if (args.startFrame + durationFrames - 1 > scene.durationFrames) throw new Error('Dialogue block exceeds scene duration');
      if (args.trackId && !(scene.audioTracks ?? []).some(track => track.id === args.trackId)) throw new Error('Target audio track not found');
      let targetInstance = null;
      let generatedVisemes = [];
      let alignment = null;
      if (args.autoLipSync) {
        if (!args.instanceId) throw new Error('autoLipSync requires an instanceId');
        targetInstance = scene.characters.find(item => item.id === args.instanceId);
        if (!targetInstance) throw new Error('Character instance not found');
        const character = project.characters.find(item => item.id === targetInstance.characterId);
        if (!character?.skeleton?.bones?.some(bone => bone.id === 'head')) throw new Error('Lip-sync requires a Character DNA skeleton with a head bone');
        const words = russianVisemes(args.text);
        const speech = getSpeechRegions(wav);
        if (!speech.regions.length) throw new Error('No speech-like audio activity detected');
        generatedVisemes = estimateVisemes(words, speech.regions, wav.duration, project.settings.fps, args.startFrame)
          .filter(event => event.frame <= scene.durationFrames);
        const dialogueEndFrame = Math.min(scene.durationFrames, args.startFrame + durationFrames - 1);
        const finalViseme = generatedVisemes.at(-1);
        if (!finalViseme || finalViseme.viseme !== 'rest') {
          if (finalViseme?.frame === dialogueEndFrame) finalViseme.viseme = 'rest';
          else generatedVisemes.push({ frame: dialogueEndFrame, viseme: 'rest' });
        }
        alignment = {
          method: 'transcript-guided-energy-assisted-estimate', estimated: true, phonemeRecognition: false,
          transcriptWords: words.length, speechRegionsSeconds: speech.regions, peakRms: speech.peak,
          confidence: 'low-to-medium; manual frame-readback review required', audioDurationSeconds: wav.duration,
          fps: project.settings.fps,
        };
      }
      const asset = buildAssetRecord({
        name: args.assetName ?? ('Dialogue - ' + args.text.slice(0, 64)),
        category: 'audio', mimeType: 'audio/wav', dataBase64: args.wavBase64,
        description: (voiceId ?? 'external voice') + ': ' + args.text,
        tags: ['voiceover','dialogue', ...(voiceId ? ['piper','ru-RU',voiceId] : ['external'])],
      }, crypto.randomUUID());
      const existing = (project.assets ?? []).find(item => item.sha256 === asset.sha256 && item.category === 'audio' && item.mimeType === 'audio/wav');
      const selectedAsset = existing ?? asset;
      if (!existing) {
        if ((project.assets ?? []).length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        project.assets ??= [];
        project.assets.push(asset);
      }
      scene.assetIds ??= [];
      if (!scene.assetIds.includes(selectedAsset.id)) {
        if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds.push(selectedAsset.id);
      }
      scene.audioClips ??= [];
      if (scene.audioClips.length >= 128) throw new Error('Scene audio timeline is limited to 128 clips');
      const clip = {
        id: crypto.randomUUID(), assetId: selectedAsset.id, startFrame: args.startFrame,
        durationFrames, gain: args.gain ?? 1, ...(args.trackId ? { trackId: args.trackId } : {}),
      };
      scene.audioClips.push(clip);
      let visemeKeyframes = [];
      if (targetInstance && generatedVisemes.length) {
        const existingKeys = targetInstance.mouthKeyframes ?? [];
        const occupiedFrames = new Set(existingKeys.map(key => key.frame));
        const linked = generatedVisemes
          .filter(event => !occupiedFrames.has(event.frame))
          .map(event => ({ id: crypto.randomUUID(), frame: event.frame, viseme: event.viseme, audioClipId: clip.id }));
        if (existingKeys.length + linked.length > 1000) throw new Error('Dialogue lip-sync exceeds the 1,000-key project limit');
        targetInstance.mouthKeyframes = [...existingKeys, ...linked].sort((a, b) => a.frame - b.frame);
        visemeKeyframes = linked;
      }
      return {
        sceneId: scene.id, asset: publicAssetMetadata(selectedAsset), clip, text: args.text, voiceId,
        reusedExistingAsset: Boolean(existing), durationFrames,
        lipSync: targetInstance ? { instanceId: targetInstance.id, visemeKeyframes, keyframeCount: visemeKeyframes.length, alignment } : null,
      };
    });
  }
  if (name === 'studio_audio_generate_ducking') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const result = buildVoiceDuckingAutomation({
        scene,
        voiceTrackId: args.voiceTrackId,
        targetTrackId: args.targetTrackId,
        duckDb: args.duckDb ?? -12,
        attackFrames: args.attackFrames ?? 3,
        releaseFrames: args.releaseFrames ?? 10,
        replaceExisting: args.replaceExisting ?? false,
      });
      const target = scene.audioTracks.find(track => track.id === args.targetTrackId);
      target.gainAutomation = result.points;
      return {
        sceneId: scene.id, targetTrackId: target.id, voiceTrackId: args.voiceTrackId,
        gainAutomation: target.gainAutomation, ...result,
        explanation: 'Gain keys are absolute linear multipliers. The target track returns to its static gain outside dialogue intervals.',
      };
    });
  }
  if (name === 'studio_audio_read_lipsync') {
    const current = await currentProject(client, userId, args.name);
    if (!current) throw new Error('Project not found');
    const scene = requireScene(current.project, args.sceneId);
    const instance = scene.characters.find(item => item.id === args.instanceId);
    if (!instance) throw new Error('Character instance not found');
    const keyframes = [...(instance.mouthKeyframes ?? [])].sort((a, b) => a.frame - b.frame);
    return {
      projectName: args.name, projectSha256: current.revision.sha256,
      sceneId: scene.id, instanceId: instance.id, sceneDurationFrames: scene.durationFrames,
      fps: current.project.settings.fps,
      visemeKeyframes: keyframes, keyframeCount: keyframes.length,
      semantics: 'Each viseme is active from its frame through the frame before the next keyframe.',
      automaticAlignment: false,
    };
  }
  if (name === 'studio_audio_set_lipsync') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const instance = scene.characters.find(item => item.id === args.instanceId);
      if (!instance) throw new Error('Character instance not found');
      const character = project.characters.find(item => item.id === instance.characterId);
      if (!character?.skeleton?.bones?.some(bone => bone.id === 'head')) throw new Error('Lip-sync requires a Character DNA skeleton with a head bone');
      const frames = new Set();
      for (const event of args.visemes) {
        if (!Number.isInteger(event.frame) || event.frame < 1 || event.frame > scene.durationFrames) throw new Error('Lip-sync keyframe is outside the scene duration');
        if (frames.has(event.frame)) throw new Error('Lip-sync keyframes must use unique frame positions');
        frames.add(event.frame);
      }
      instance.mouthKeyframes = args.visemes
        .map(event => ({ id: crypto.randomUUID(), frame: event.frame, viseme: event.viseme }))
        .sort((a, b) => a.frame - b.frame);
      return {
        sceneId: scene.id, instanceId: instance.id,
        visemeKeyframes: instance.mouthKeyframes,
        keyframeCount: instance.mouthKeyframes.length,
        cleared: instance.mouthKeyframes.length === 0,
      };
    });
  }
  if(name==='studio_audio_align_lipsync_from_transcript'){
    const current=await currentProject(client,userId,args.name);if(!current)throw new Error('Project not found');
    const scene=requireScene(current.project,args.sceneId),instance=scene.characters.find(x=>x.id===args.instanceId);
    if(!instance)throw new Error('Character instance not found');
    const character=current.project.characters.find(x=>x.id===instance.characterId);
    if(!character?.skeleton?.bones?.some(x=>x.id==='head'))throw new Error('Lip-sync requires a Character DNA head bone');
    const wav=decodeWavPcm16(args.wavBase64),fps=current.project.settings.fps,frames=Math.ceil(wav.duration*fps);
    if(args.startFrame+frames-1>scene.durationFrames)throw new Error('Voiceover exceeds scene duration');
    const words=russianVisemes(args.transcript),speech=getSpeechRegions(wav);
    if(!speech.regions.length)throw new Error('No speech-like audio activity detected');
    const events=estimateVisemes(words,speech.regions,wav.duration,fps,args.startFrame);
    if(events.length>1000)throw new Error('Estimated lip-sync exceeds 1,000 keyframes');
    return await mutateProject(client,userId,args,project=>{
      const target=requireScene(project,args.sceneId).characters.find(x=>x.id===args.instanceId);if(!target)throw new Error('Character instance not found');
      target.mouthKeyframes=events.map(e=>({id:crypto.randomUUID(),frame:e.frame,viseme:e.viseme}));
      return {instanceId:target.id,visemeKeyframes:target.mouthKeyframes,keyframeCount:events.length,
        alignment:{method:'transcript-guided-energy-assisted-estimate',estimated:true,phonemeRecognition:false,
          transcriptWords:words.length,speechRegionsSeconds:speech.regions,peakRms:speech.peak,
          confidence:'low-to-medium; manual frame-readback review required',audioDurationSeconds:wav.duration,fps}};
    });
  }
  if (name === 'studio_audio_read_timeline') {
    const current = await currentProject(client, userId, args.name);
    if (!current) throw new Error('Project not found');
    const scene = requireScene(current.project, args.sceneId);
    const assets = new Map((current.project.assets ?? []).map(asset => [asset.id, asset]));
    const clips = (scene.audioClips ?? []).map(clip => {
      const asset = assets.get(clip.assetId);
      return {
        ...clip,
        startSeconds: (clip.startFrame - 1) / current.project.settings.fps,
        durationSeconds: clip.durationFrames / current.project.settings.fps,
        asset: asset ? publicAssetMetadata(asset) : null,
      };
    }).sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
    return {
      projectName: args.name, projectSha256: current.revision.sha256,
      sceneId: scene.id, sceneName: scene.name, fps: current.project.settings.fps,
      durationFrames: scene.durationFrames, durationSeconds: scene.durationFrames / current.project.settings.fps,
      tracks: scene.audioTracks ?? [], clips, clipCount: clips.length,
      trackCount: (scene.audioTracks ?? []).length,
      voiceoverRuntime: { engine: 'Piper VITS + ONNX Runtime Web', voice: 'ru_RU-ruslan-medium', inferenceLocation: 'browser-local', mcpSynthesisAvailable: false },
    };
  }
  if (name === 'studio_audio_create_track') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      scene.audioTracks ??= [];
      if (scene.audioTracks.length >= 16) throw new Error('Scene audio mixer is limited to 16 tracks');
      const track = { id: crypto.randomUUID(), name: args.trackName, gain: args.gain ?? 1, pan: args.pan ?? 0, muted: false, solo: false };
      scene.audioTracks.push(track);
      return { sceneId: scene.id, track };
    });
  }
  if (name === 'studio_audio_update_track') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const track = (scene.audioTracks ?? []).find(item => item.id === args.trackId);
      if (!track) throw new Error('Audio track not found');
      if (!args.patch || !Object.keys(args.patch).length || Object.keys(args.patch).some(key => !TRACK_PATCH_FIELDS.has(key))) throw new Error('Audio track patch contains unsupported fields');
      Object.assign(track, args.patch);
      return { sceneId: scene.id, track };
    });
  }
  if (name === 'studio_audio_delete_track') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const track = (scene.audioTracks ?? []).find(item => item.id === args.trackId);
      if (!track) throw new Error('Audio track not found');
      const detachedClipIds = (scene.audioClips ?? []).filter(clip => clip.trackId === track.id).map(clip => clip.id);
      scene.audioClips = (scene.audioClips ?? []).map(clip => clip.trackId === track.id ? (({ trackId, ...rest }) => rest)(clip) : clip);
      scene.audioTracks = scene.audioTracks.filter(item => item.id !== track.id);
      return { sceneId: scene.id, deletedTrackId: track.id, detachedClipIds };
    });
  }
  if (name === 'studio_audio_create_clip') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const asset = (project.assets ?? []).find(item => item.id === args.assetId);
      if (!asset || asset.category !== 'audio' || asset.mimeType !== 'audio/wav') throw new Error('Audio clips require an existing audio/wav project asset');
      if (args.trackId && !(scene.audioTracks ?? []).some(track => track.id === args.trackId)) throw new Error('Target audio track not found');
      scene.assetIds ??= [];
      if (!scene.assetIds.includes(asset.id)) {
        if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds.push(asset.id);
      }
      scene.audioClips ??= [];
      if (scene.audioClips.length >= 128) throw new Error('Scene audio timeline is limited to 128 clips');
      const clip = {
        id: crypto.randomUUID(), assetId: asset.id, startFrame: args.startFrame,
        durationFrames: args.durationFrames, gain: args.gain ?? 1,
        ...(args.sourceStartFrame !== undefined ? { sourceStartFrame: args.sourceStartFrame } : {}),
        ...(args.trackId ? { trackId: args.trackId } : {}),
        ...(args.pan !== undefined ? { pan: args.pan } : {}),
        ...(args.muted !== undefined ? { muted: args.muted } : {}),
        ...(args.fadeInFrames !== undefined ? { fadeInFrames: args.fadeInFrames } : {}),
        ...(args.fadeOutFrames !== undefined ? { fadeOutFrames: args.fadeOutFrames } : {}),
      };
      scene.audioClips.push(clip);
      return { sceneId: scene.id, clip };
    });
  }
  if (name === 'studio_audio_update_clip') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const clip = (scene.audioClips ?? []).find(item => item.id === args.clipId);
      if (!clip) throw new Error('Audio clip not found');
      if (!args.patch || !Object.keys(args.patch).length || Object.keys(args.patch).some(key => !CLIP_PATCH_FIELDS.has(key))) throw new Error('Audio clip patch contains unsupported fields');
      Object.assign(clip, args.patch);
      return { sceneId: scene.id, clip };
    });
  }
  if (name === 'studio_audio_delete_clip') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      if (!(scene.audioClips ?? []).some(item => item.id === args.clipId)) throw new Error('Audio clip not found');
      scene.audioClips = scene.audioClips.filter(item => item.id !== args.clipId);
      return { sceneId: scene.id, deletedClipId: args.clipId };
    });
  }
  if (name === 'studio_audio_batch_update_clips') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const ids = args.updates.map(item => item.clipId);
      if (new Set(ids).size !== ids.length) throw new Error('Batch contains duplicate audio clip IDs');
      const clips = new Map((scene.audioClips ?? []).map(clip => [clip.id, clip]));
      for (const update of args.updates) {
        const clip = clips.get(update.clipId);
        if (!clip) throw new Error('Audio clip not found: ' + update.clipId);
        if (!update.patch || !Object.keys(update.patch).length || Object.keys(update.patch).some(key => !CLIP_PATCH_FIELDS.has(key))) throw new Error('Audio clip batch patch contains unsupported fields');
        Object.assign(clip, update.patch);
      }
      return { sceneId: scene.id, updatedClips: (scene.audioClips ?? []).filter(clip => ids.includes(clip.id)) };
    });
  }
  if (name === 'studio_audio_attach_voiceover') {
    return await mutateProject(client, userId, args, project => {
      const scene = requireScene(project, args.sceneId);
      const voiceId = args.voiceId ?? null;
      const asset = buildAssetRecord({
        name: args.assetName, category: 'audio', mimeType: 'audio/wav',
        dataBase64: args.wavBase64,
        description: (voiceId ?? 'external voice') + ': ' + args.text,
        tags: ['voiceover', ...(voiceId ? ['piper','ru-RU',voiceId] : ['external'])],
      }, crypto.randomUUID());
      const durationFrames = args.durationFrames ?? wavDurationFrames(args.wavBase64, project.settings.fps);
      const existing = (project.assets ?? []).find(item => item.sha256 === asset.sha256 && item.category === 'audio' && item.mimeType === 'audio/wav');
      const selectedAsset = existing ?? asset;
      if (!existing) {
        if ((project.assets ?? []).length >= MAX_PROJECT_ASSETS) throw new Error('Project asset count exceeds the 100-asset limit');
        project.assets ??= [];
        project.assets.push(asset);
      }
      scene.assetIds ??= [];
      if (!scene.assetIds.includes(selectedAsset.id)) {
        if (scene.assetIds.length >= 100) throw new Error('Scene asset reference limit reached');
        scene.assetIds.push(selectedAsset.id);
      }
      scene.audioClips ??= [];
      if (scene.audioClips.length >= 128) throw new Error('Scene audio timeline is limited to 128 clips');
      if (args.trackId && !(scene.audioTracks ?? []).some(track => track.id === args.trackId)) throw new Error('Target audio track not found');
      const clip = {
        id: crypto.randomUUID(), assetId: selectedAsset.id, startFrame: args.startFrame,
        durationFrames, gain: args.gain ?? 1, ...(args.trackId ? { trackId: args.trackId } : {}),
      };
      scene.audioClips.push(clip);
      return { sceneId: scene.id, asset: publicAssetMetadata(selectedAsset), clip, reusedExistingAsset: Boolean(existing), text: args.text, voiceId };
    });
  }
  throw new Error('Unknown audio tool: ' + name);
}
