import { Buffer } from 'node:buffer';

const DEFAULT_SAMPLE_RATE = 44100;
const MAX_MIX_SECONDS = 300;

function decodePcmWav(dataBase64) {
  if (typeof dataBase64 !== 'string' || dataBase64.length > 2796204) throw new Error('Audio asset exceeds the embedded WAV limit');
  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Audio clip is not a RIFF/WAVE file');
  const riffEnd = bytes.readUInt32LE(4) + 8;
  if (riffEnd > bytes.length || riffEnd < 12) throw new Error('WAV RIFF length is invalid');
  let format, channels, sampleRate, bits, blockAlign, dataOffset, dataBytes;
  for (let offset = 12; offset + 8 <= riffEnd;) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > riffEnd) throw new Error('WAV contains an invalid RIFF chunk length');
    if (id === 'fmt ') {
      if (size < 16) throw new Error('WAV format chunk is incomplete');
      format = bytes.readUInt16LE(body);
      channels = bytes.readUInt16LE(body + 2);
      sampleRate = bytes.readUInt32LE(body + 4);
      blockAlign = bytes.readUInt16LE(body + 12);
      bits = bytes.readUInt16LE(body + 14);
    } else if (id === 'data') {
      dataOffset = body;
      dataBytes = size;
    }
    offset = body + size + (size % 2);
  }
  if (format !== 1 || ![1, 2].includes(channels) || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000 || bits !== 16 || blockAlign !== channels * 2 || !Number.isInteger(dataOffset) || !Number.isInteger(dataBytes) || dataBytes % blockAlign !== 0) {
    throw new Error('Audio assets must be PCM16 mono/stereo WAV at 8–96 kHz');
  }
  const frames = dataBytes / blockAlign;
  const samples = new Float32Array(frames * channels);
  for (let index = 0; index < samples.length; index += 1) samples[index] = bytes.readInt16LE(dataOffset + index * 2) / 32768;
  return { samples, frames, channels, sampleRate };
}

function automationValue(points, frame, fallback) {
  if (!Array.isArray(points) || points.length === 0) return fallback;
  const sorted = points;
  if (frame <= sorted[0].frame) return sorted[0].value;
  const last = sorted[sorted.length - 1];
  if (frame >= last.frame) return last.value;
  let low = 0, high = sorted.length - 1;
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle].frame <= frame) low = middle;
    else high = middle;
  }
  const from = sorted[low], to = sorted[high];
  const amount = (frame - from.frame) / (to.frame - from.frame);
  return from.value + (to.value - from.value) * amount;
}

function readSample(decoded, frame, channel) {
  if (frame < 0 || frame >= decoded.frames) return 0;
  const left = Math.floor(frame);
  const right = Math.min(decoded.frames - 1, left + 1);
  const fraction = frame - left;
  const channelIndex = decoded.channels === 1 ? 0 : channel;
  const a = decoded.samples[left * decoded.channels + channelIndex];
  const b = decoded.samples[right * decoded.channels + channelIndex];
  return a + (b - a) * fraction;
}

function encodeStereoPcm16(left, right, sampleRate) {
  const frameCount = Math.min(left.length, right.length);
  const bytes = Buffer.allocUnsafe(44 + frameCount * 4);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(36 + frameCount * 4, 4);
  bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(frameCount * 4, 40);
  let peak = 0;
  for (let index = 0; index < frameCount; index += 1) peak = Math.max(peak, Math.abs(left[index]), Math.abs(right[index]));
  const limiter = peak > 0.98 ? 0.98 / peak : 1;
  for (let index = 0; index < frameCount; index += 1) {
    const l = Math.max(-1, Math.min(1, left[index] * limiter));
    const r = Math.max(-1, Math.min(1, right[index] * limiter));
    bytes.writeInt16LE(Math.round(l * (l < 0 ? 32768 : 32767)), 44 + index * 4);
    bytes.writeInt16LE(Math.round(r * (r < 0 ? 32768 : 32767)), 46 + index * 4);
  }
  return bytes;
}

/**
 * Deterministic Node-side PCM mixdown for immutable cloud render snapshots.
 * Applies clip/track gain, pan, mute/solo, frame automation and linear fades.
 * The five-minute cap matches the render worker's 64 MiB WAV upload budget.
 */
export function renderSceneAudioWavNode(project, sceneId, { sampleRate = DEFAULT_SAMPLE_RATE, maxDurationSeconds = MAX_MIX_SECONDS } = {}) {
  const scene = project?.scenes?.find(item => item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  const clips = scene.audioClips ?? [];
  if (!clips.length) return null;
  const fps = project.settings?.fps;
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) throw new Error('Project FPS is outside the audio renderer limits');
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) throw new Error('Audio output sample rate is invalid');
  const sceneDurationSeconds = scene.durationFrames / fps;
  const tracks = scene.audioTracks ?? [];
  const trackById = new Map(tracks.map(track => [track.id, track]));
  const trackAutomation = new Map(tracks.map(track => [track.id, {
    gain: [...(track.gainAutomation ?? [])].sort((a, b) => a.frame - b.frame),
    pan: [...(track.panAutomation ?? [])].sort((a, b) => a.frame - b.frame),
  }]));
  const hasSolo = tracks.some(track => track.solo && !track.muted);
  const assets = new Map((project.assets ?? []).map(asset => [asset.id, asset]));
  const decodedAssets = new Map();
  const renderClips = [];

  for (const clip of clips) {
    if (clip.muted) continue;
    const track = clip.trackId ? trackById.get(clip.trackId) : null;
    if (track?.muted || (hasSolo && !track?.solo)) continue;
    const asset = assets.get(clip.assetId);
    if (!asset || asset.category !== 'audio' || asset.mimeType !== 'audio/wav') throw new Error('Audio clip references a missing or unsupported WAV asset');
    let decoded = decodedAssets.get(asset.id);
    if (!decoded) {
      decoded = decodePcmWav(asset.dataBase64);
      decodedAssets.set(asset.id, decoded);
    }
    const sourceStartSeconds = ((clip.sourceStartFrame ?? 1) - 1) / fps;
    const timelineStartSeconds = (clip.startFrame - 1) / fps;
    const clipDurationSeconds = clip.durationFrames / fps;
    const availableSeconds = Math.max(0, decoded.frames / decoded.sampleRate - sourceStartSeconds);
    const playableSeconds = Math.min(clipDurationSeconds, availableSeconds, sceneDurationSeconds - timelineStartSeconds);
    if (playableSeconds <= 0 || timelineStartSeconds >= sceneDurationSeconds) continue;
    renderClips.push({ clip, track, decoded, sourceStartSeconds, timelineStartSeconds, playableSeconds });
  }

  if (!renderClips.length) return null;
  const durationSeconds = Math.max(...renderClips.map(item => item.timelineStartSeconds + item.playableSeconds));
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > maxDurationSeconds) {
    throw new Error('Server MP4 audio mix is limited to five minutes by the render worker WAV quota');
  }
  const frameCount = Math.ceil(durationSeconds * sampleRate);
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);

  for (const item of renderClips) {
    const { clip, track, decoded, sourceStartSeconds, timelineStartSeconds, playableSeconds } = item;
    const outputStart = Math.max(0, Math.floor(timelineStartSeconds * sampleRate));
    const outputEnd = Math.min(frameCount, Math.ceil((timelineStartSeconds + playableSeconds) * sampleRate));
    const fadeInSeconds = Math.min((clip.fadeInFrames ?? 0) / fps, playableSeconds);
    const fadeOutSeconds = Math.min((clip.fadeOutFrames ?? 0) / fps, Math.max(0, playableSeconds - fadeInSeconds));
    const clipGain = clip.gain ?? 1;
    const automation = track ? trackAutomation.get(track.id) : null;

    for (let outputIndex = outputStart; outputIndex < outputEnd; outputIndex += 1) {
      const elapsed = outputIndex / sampleRate - timelineStartSeconds;
      const frame = clip.startFrame + elapsed * fps;
      const sourcePosition = (sourceStartSeconds + elapsed) * decoded.sampleRate;
      let fade = 1;
      if (fadeInSeconds > 0) fade = Math.min(fade, Math.max(0, elapsed / fadeInSeconds));
      if (fadeOutSeconds > 0) fade = Math.min(fade, Math.max(0, (playableSeconds - elapsed) / fadeOutSeconds));
      const trackGain = track ? automationValue(automation?.gain, frame, track.gain ?? 1) : 1;
      const trackPan = track ? automationValue(automation?.pan, frame, track.pan ?? 0) : 0;
      const pan = Math.max(-1, Math.min(1, trackPan + (clip.pan ?? 0)));
      const angle = (pan + 1) * Math.PI / 4;
      const leftPan = Math.cos(angle) * Math.SQRT2;
      const rightPan = Math.sin(angle) * Math.SQRT2;
      const gain = clipGain * trackGain * fade;
      const sourceLeft = readSample(decoded, sourcePosition, 0);
      const sourceRight = readSample(decoded, sourcePosition, decoded.channels === 1 ? 0 : 1);
      left[outputIndex] += sourceLeft * gain * leftPan;
      right[outputIndex] += sourceRight * gain * rightPan;
    }
  }
  return encodeStereoPcm16(left, right, sampleRate);
}

export const NODE_AUDIO_RENDER_LIMITS = Object.freeze({ sampleRate: DEFAULT_SAMPLE_RATE, maxDurationSeconds: MAX_MIX_SECONDS, maxChannels: 2, bitDepth: 16 });
