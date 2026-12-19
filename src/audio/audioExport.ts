import type { RimProject } from "../core/types";
import { scheduleAudioAutomation } from "./audioAutomation.mjs";
import { selectAudioClipsForExport } from "./audioRouting.mjs";
import { createAudioTrackEffectChain } from "./audioEffects.mjs";

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("Экспорт аудио отменён");
    error.name = "AbortError";
    throw error;
  }
}

function encodeStereoPcm16(left: Float32Array, right: Float32Array, sampleRate: number): Blob {
  const frameCount = Math.min(left.length, right.length);
  const bytes = new ArrayBuffer(44 + frameCount * 4);
  const view = new DataView(bytes);
  const write = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + frameCount * 4, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, frameCount * 4, true);
  for (let index = 0; index < frameCount; index += 1) {
    const l = Math.max(-1, Math.min(1, left[index]));
    const r = Math.max(-1, Math.min(1, right[index]));
    view.setInt16(44 + index * 4, Math.round(l * (l < 0 ? 32768 : 32767)), true);
    view.setInt16(46 + index * 4, Math.round(r * (r < 0 ? 32768 : 32767)), true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

/** Offline, deterministic stereo mixdown for every active scene audio clip. */
export async function exportSceneAudioWav(
  project: RimProject,
  sceneId: string,
  options: { onProgress?: (message: string) => void; signal?: AbortSignal; trackId?: string } = {},
): Promise<Blob> {
  const scene = project.scenes.find(item => item.id === sceneId);
  if (!scene) throw new Error("Сцена не найдена");
  const tracks = scene.audioTracks ?? [];
  const clips = selectAudioClipsForExport(scene, options.trackId);
  if (!clips.length) throw new Error("В сцене нет активных аудиоклипов для сведения");
  const sampleRate = 44100;
  const durationSeconds = scene.durationFrames / project.settings.fps;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 300) {
    throw new Error("Локальный стереомикс ограничен длительностью 5 минут из-за памяти браузера");
  }
  if (typeof OfflineAudioContext === "undefined") throw new Error("Браузер не поддерживает OfflineAudioContext");
  const frameCount = Math.ceil(durationSeconds * sampleRate);
  const context = new OfflineAudioContext(2, frameCount, sampleRate);
  const master = context.createDynamicsCompressor();
  master.threshold.value = -1;
  master.knee.value = 0;
  master.ratio.value = 12;
  master.attack.value = 0.003;
  master.release.value = 0.18;
  master.connect(context.destination);
  const trackInputs = new Map<string, GainNode>();
  for (const track of tracks) trackInputs.set(track.id, createAudioTrackEffectChain(context, master, track.effects));

  for (let index = 0; index < clips.length; index += 1) {
    throwIfAborted(options.signal);
    const clip = clips[index];
    const asset = project.assets?.find(item => item.id === clip.assetId && item.category === "audio" && item.mimeType === "audio/wav");
    if (!asset) throw new Error("Не найден WAV-ресурс аудиоклипа " + clip.id);
    options.onProgress?.(`Подготовка дорожки ${index + 1} из ${clips.length}`);
    const binary = atob(asset.dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let byte = 0; byte < binary.length; byte += 1) bytes[byte] = binary.charCodeAt(byte);
    const decoded = await context.decodeAudioData(bytes.buffer.slice(0));
    throwIfAborted(options.signal);
    const sourceOffset = ((clip.sourceStartFrame ?? 1) - 1) / project.settings.fps;
    const availableDuration = Math.max(0, decoded.duration - sourceOffset);
    const clipDuration = Math.min(availableDuration, clip.durationFrames / project.settings.fps);
    if (clipDuration <= 0) continue;
    const startAt = (clip.startFrame - 1) / project.settings.fps;
    if (startAt >= durationSeconds) continue;
    const playableDuration = Math.min(clipDuration, durationSeconds - startAt);
    const source = context.createBufferSource();
    const panner = context.createStereoPanner();
    const gain = context.createGain();
    const trackGain = context.createGain();
    const track = tracks.find(candidate => candidate.id === clip.trackId);
    source.buffer = decoded;
    scheduleAudioAutomation(panner.pan, track?.panAutomation, track?.pan ?? 0, clip.startFrame, clip.startFrame + clip.durationFrames, clip.startFrame, startAt, project.settings.fps, clip.pan ?? 0, 1, -1, 1);
    const fadeIn = Math.min((clip.fadeInFrames ?? 0) / project.settings.fps, playableDuration);
    const fadeOut = Math.min((clip.fadeOutFrames ?? 0) / project.settings.fps, Math.max(0, playableDuration - fadeIn));
    const clipGain = clip.gain;
    scheduleAudioAutomation(trackGain.gain, track?.gainAutomation, track?.gain ?? 1, clip.startFrame, clip.startFrame + clip.durationFrames, clip.startFrame, startAt, project.settings.fps, 0, 1, 0, 2);
    gain.gain.setValueAtTime(fadeIn > 0 ? 0 : clipGain, startAt);
    if (fadeIn > 0) gain.gain.linearRampToValueAtTime(clipGain, startAt + fadeIn);
    if (fadeOut > 0) {
      const fadeOutAt = startAt + playableDuration - fadeOut;
      if (fadeOutAt > startAt) gain.gain.setValueAtTime(clipGain, fadeOutAt);
      gain.gain.linearRampToValueAtTime(0, startAt + playableDuration);
    }
    source.connect(panner);
    panner.connect(gain);
    gain.connect(trackGain);
    const trackInput = clip.trackId ? trackInputs.get(clip.trackId) : undefined;
    trackGain.connect(trackInput ?? master);
    source.start(startAt, sourceOffset, playableDuration);
  }

  options.onProgress?.("Сведение стереомикса и мастер-компрессия…");
  const rendered = await context.startRendering();
  throwIfAborted(options.signal);
  const wav = encodeStereoPcm16(rendered.getChannelData(0), rendered.getChannelData(1), sampleRate);
  options.onProgress?.(`WAV готов · ${(wav.size / 1024 / 1024).toFixed(2)} MiB · 44,1 kHz · Stereo · PCM 16-bit`);
  return wav;
}
