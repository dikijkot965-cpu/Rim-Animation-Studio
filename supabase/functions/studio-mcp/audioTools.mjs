import { buildAssetRecord, publicAssetMetadata, MAX_PROJECT_ASSETS } from './_shared/src/core/assetPipeline.mjs';

const SHA256 = /^[0-9a-f]{64}$/;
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
  let binary;
  try { binary = atob(dataBase64); } catch { throw new Error('Voiceover payload must be canonical base64 WAV data'); }
  if (binary.length < 44 || binary.length > 2 * 1024 * 1024) throw new Error('Voiceover WAV must be between 44 bytes and 2 MiB');
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) throw new Error('Voiceover must be a RIFF/WAVE file');
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd !== bytes.length) throw new Error('WAV RIFF length does not match the payload');
  let format, channels, sampleRate, bits, blockAlign, dataBytes;
  for (let offset = 12; offset + 8 <= riffEnd;) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = view.getUint32(offset + 4, true), body = offset + 8;
    if (body + size > riffEnd) throw new Error('WAV contains an invalid RIFF chunk length');
    if (id === 'fmt ') {
      if (size < 16) throw new Error('WAV format chunk is incomplete');
      format = view.getUint16(body, true); channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true); blockAlign = view.getUint16(body + 12, true); bits = view.getUint16(body + 14, true);
    } else if (id === 'data') dataBytes = size;
    offset = body + size + (size % 2);
  }
  if (format !== 1 || ![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || bits !== 16 || blockAlign !== channels * 2 || !Number.isInteger(dataBytes) || dataBytes % blockAlign !== 0) {
    throw new Error('Voiceover WAV must be PCM16 mono or stereo at 8–96 kHz');
  }
  return Math.max(1, Math.ceil(dataBytes / (sampleRate * blockAlign) * fps));
}

function requireScene(project, sceneId) {
  const scene = project.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  return scene;
}

export async function dispatchAudioTool(client, userId, name, args, { currentProject, mutateProject }) {
  if (name === 'studio_audio_voiceover_status') {
    return {
      synthesis: 'browser-local', engine: 'Piper VITS + ONNX Runtime Web',
      voice: 'ru_RU-ruslan-medium', language: 'ru-RU',
      voices: [{ id: 'ru_RU-ruslan-medium', label: 'Руслан' }, { id: 'ru_RU-irina-medium', label: 'Ирина' }, { id: 'ru_RU-dmitri-medium', label: 'Дмитрий' }, { id: 'ru_RU-denis-medium', label: 'Денис' }],
      firstUseRequiresNetwork: true, cachedUseOffline: true,
      maxTextCharacters: 1200, maxEmbeddedWavBytes: 2 * 1024 * 1024,
      mcpCanSynthesize: false, mcpCanImportGeneratedWav: true,
      note: 'TTS inference remains local to the Studio browser; MCP can attach the resulting WAV and fully manage its timeline.',
    };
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
