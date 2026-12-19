import type { CharacterDNA, RimProject, Scene, DrawingObject } from '../core/types';
import { drawCharacter } from './characterSkinning';
import { evaluateDrawingObject, evaluateSceneFrame } from './sceneEvaluator';
import { applyCameraTransform } from './camera';
import { exportSceneAudioWav } from '../audio/audioExport';
import { scheduleAudioAutomation } from '../audio/audioAutomation.mjs';

const MAX_BROWSER_RENDER_WIDTH = 3840;
const MAX_BROWSER_RENDER_HEIGHT = 2160;
const MAX_BROWSER_RENDER_PIXELS = MAX_BROWSER_RENDER_WIDTH * MAX_BROWSER_RENDER_HEIGHT;
const MAX_BROWSER_RENDER_FRAMES = 10_800;

function drawObject(ctx: CanvasRenderingContext2D, object: DrawingObject, frame: number, evaluated = evaluateDrawingObject(object, frame)): void {
  const transform = evaluated.transform;
  ctx.save();
  ctx.globalAlpha *= Math.max(0, Math.min(1, transform.opacity));
  ctx.translate(transform.x + object.width / 2, transform.y + object.height / 2);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scaleX, transform.scaleY);
  ctx.translate(-object.x - object.width / 2, -object.y - object.height / 2);
  ctx.lineWidth = object.strokeWidth;
  ctx.strokeStyle = object.stroke;
  ctx.fillStyle = object.fill;

  if (object.kind === 'rect') {
    if (object.fill !== 'transparent') ctx.fillRect(object.x, object.y, object.width, object.height);
    ctx.strokeRect(object.x, object.y, object.width, object.height);
  } else if (object.kind === 'ellipse') {
    ctx.beginPath();
    ctx.ellipse(object.x + object.width / 2, object.y + object.height / 2,
      Math.abs(object.width / 2), Math.abs(object.height / 2), 0, 0, Math.PI * 2);
    if (object.fill !== 'transparent') ctx.fill();
    ctx.stroke();
  } else if (object.points?.length) {
    ctx.beginPath();
    ctx.moveTo(object.points[0].x, object.points[0].y);
    for (const point of object.points.slice(1)) ctx.lineTo(point.x, point.y);
    ctx.stroke();
  }
  ctx.restore();
}

export function validateBrowserRenderSettings(width: number, height: number, fps: number, frameCount: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error('Некорректное разрешение проекта');
  }
  if (width > MAX_BROWSER_RENDER_WIDTH || height > MAX_BROWSER_RENDER_HEIGHT || width * height > MAX_BROWSER_RENDER_PIXELS) {
    throw new Error('Браузерный рендер ограничен 3840×2160. Для больших разрешений потребуется серверный рендерер.');
  }
  if (!Number.isFinite(fps) || fps <= 0 || fps > 60) {
    throw new Error('Браузерный видеорендер поддерживает частоту от 1 до 60 FPS');
  }
  if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > MAX_BROWSER_RENDER_FRAMES) {
    throw new Error('Браузерный экспорт ограничен 10 800 кадрами. Для более длинных сцен используйте серверный рендерер.');
  }
}

/** Render one exact project frame at the project's native output resolution. */
export function renderSceneFrame(
  context: CanvasRenderingContext2D,
  scene: Scene,
  width: number,
  height: number,
  frame: number,
  characters: CharacterDNA[] = [],
  fps = 24,
): void {
  context.clearRect(0, 0, width, height);
  context.fillStyle = scene.background;
  context.fillRect(0, 0, width, height);
  context.save();
  applyCameraTransform(context, scene.camera, width, height, frame);
  const evaluated = evaluateSceneFrame(scene, characters, frame, width, height, fps);
  for (const item of evaluated.items) {
    if (item.kind === 'layer') {
      context.save();
      context.globalAlpha *= Math.max(0, Math.min(1, item.layer.opacity));
      for (const evaluatedObject of item.objects) drawObject(context, evaluatedObject.object, evaluated.frame, evaluatedObject);
      context.restore();
      continue;
    }
    const { transform, character, pose } = item;
    const rootPosition = { x: transform.x, y: transform.y };
    context.save();
    context.translate(rootPosition.x, rootPosition.y);
    context.rotate(transform.rotation * Math.PI / 180);
    context.scale(transform.scaleX, transform.scaleY);
    context.translate(-rootPosition.x, -rootPosition.y);
    drawCharacter(context, character, rootPosition, pose);
    context.restore();
  }
  context.restore();
}

/**
 * Deterministic offline PNG frame pipeline. Only one encoded frame is retained
 * at a time; awaiting the sink applies backpressure before the next frame renders.
 */
export async function renderScenePngFrames(
  project: RimProject,
  sceneId: string,
  onFrame: (frame: number, png: Blob) => Promise<void> | void,
  onProgress?: (frame: number, total: number) => void,
  signal?: AbortSignal,
): Promise<{ framesRendered: number; totalFrames: number }> {
  throwIfAborted(signal);
  if (typeof document === 'undefined') throw new Error('PNG frame rendering requires a browser canvas');
  const scene = project.scenes.find(candidate => candidate.id === sceneId);
  if (!scene) throw new Error('Сцена не найдена');
  const { width, height, fps } = project.settings;
  validateBrowserRenderSettings(width, height, fps, scene.durationFrames);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Не удалось создать контекст рендеринга');
  let framesRendered = 0;
  const encode = () => new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Не удалось закодировать PNG-кадр')), 'image/png');
  });
  try {
    for (let frame = 1; frame <= scene.durationFrames; frame += 1) {
      throwIfAborted(signal);
      renderSceneFrame(context, scene, width, height, frame, project.characters, project.settings.fps);
      const png = await encode();
      throwIfAborted(signal);
      await onFrame(frame, png);
      throwIfAborted(signal);
      framesRendered = frame;
      onProgress?.(frame, scene.durationFrames);
    }
    return { framesRendered, totalFrames: scene.durationFrames };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export type RenderWorkerConfig = { baseUrl: string; token: string; pollIntervalMs?: number; timeoutMs?: number };
export type RenderWorkerProgress =
  | { phase: 'upload'; frame: number; total: number }
  | { phase: 'audio' }
  | { phase: 'encode' }
  | { phase: 'download' };

type RenderJobStatus = {
  id: string; status: 'uploading' | 'encoding' | 'complete' | 'failed';
  uploadedFrames: number; frameCount: number; error?: string;
};

function throwIfWorkerAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error('MP4 export cancelled');
    error.name = 'AbortError';
    throw error;
  }
}

function workerDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  throwIfWorkerAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const error = new Error('MP4 export cancelled');
      error.name = 'AbortError';
      reject(error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function workerRequest(
  url: string,
  token: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...init, headers, signal });
  if (!response.ok) {
    let detail = `Render worker returned HTTP ${response.status}`;
    try {
      const body = await response.json() as { error?: string };
      if (body.error) detail = body.error;
    } catch { /* Keep the status-based message for non-JSON responses. */ }
    throw new Error(detail);
  }
  return response;
}

/**
 * Renders a scene to H.264 MP4 through the separately deployed FFmpeg worker.
 * The bearer token is supplied at call time and is never persisted by this module.
 */
export async function renderSceneToMp4(
  project: RimProject,
  sceneId: string,
  config: RenderWorkerConfig,
  onProgress?: (progress: RenderWorkerProgress) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  throwIfWorkerAborted(signal);
  const suppliedBase = config.baseUrl.trim();
  if (!/^https?:\/\//i.test(suppliedBase)) throw new Error('Render worker URL must use HTTP or HTTPS');
  const parsedBase = new URL(suppliedBase);
  if (parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash) throw new Error('Do not include credentials, query parameters or fragments in the render worker URL');
  const baseUrl = `${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, '')}`;
  const token = config.token.trim();
  if (!token) throw new Error('Render worker token is required');
  const scene = project.scenes.find(candidate => candidate.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  const { width, height, fps } = project.settings;
  if (!Number.isInteger(fps)) throw new Error('FFmpeg export requires an integer FPS value');
  validateBrowserRenderSettings(width, height, fps, scene.durationFrames);
  const mixerTracks = scene.audioTracks ?? [];
  const hasSoloTrack = mixerTracks.some(track => track.solo);
  const hasAudio = (scene.audioClips ?? []).some(clip => {
    const track = mixerTracks.find(candidate => candidate.id === clip.trackId);
    return !clip.muted && !track?.muted && (!hasSoloTrack || Boolean(track?.solo));
  });
  const api = `${baseUrl}/v1/jobs`;
  let jobId: string | null = null;
  let outputDownloaded = false;
  const cleanup = async () => {
    if (!jobId) return;
    try { await workerRequest(`${api}/${jobId}`, token, { method: 'DELETE' }); } catch { /* Encoding jobs reject deletion; worker retention handles cleanup. */ }
  };
  try {
    const created = await workerRequest(api, token, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ width, height, fps, frameCount: scene.durationFrames, hasAudio }),
    }, signal);
    const createdBody = await created.json() as { id?: string };
    if (!createdBody.id || !/^[0-9a-f-]{36}$/i.test(createdBody.id)) throw new Error('Render worker returned an invalid job identifier');
    jobId = createdBody.id;

    await renderScenePngFrames(project, sceneId, async (frame, png) => {
      throwIfWorkerAborted(signal);
      await workerRequest(`${api}/${jobId}/frames/${frame}`, token, {
        method: 'PUT', headers: { 'content-type': 'image/png' }, body: png,
      }, signal);
      onProgress?.({ phase: 'upload', frame, total: scene.durationFrames });
    }, undefined, signal);

    throwIfWorkerAborted(signal);
    if (hasAudio) {
      onProgress?.({ phase: 'audio' });
      const mix = await exportSceneAudioWav(project, sceneId, { signal });
      await workerRequest(`${api}/${jobId}/audio`, token, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: mix }, signal);
    }
    await workerRequest(`${api}/${jobId}/complete`, token, { method: 'POST' }, signal);
    onProgress?.({ phase: 'encode' });
    const timeoutMs = Math.max(10_000, Math.min(config.timeoutMs ?? 31 * 60_000, 35 * 60_000));
    const deadline = Date.now() + timeoutMs;
    let status: RenderJobStatus | null = null;
    while (Date.now() < deadline) {
      throwIfWorkerAborted(signal);
      const response = await workerRequest(`${api}/${jobId}`, token, {}, signal);
      status = await response.json() as RenderJobStatus;
      if (status.status === 'complete') break;
      if (status.status === 'failed') throw new Error(status.error || 'FFmpeg encoding failed');
      await workerDelay(Math.max(250, Math.min(config.pollIntervalMs ?? 1000, 5000)), signal);
    }
    if (status?.status !== 'complete') throw new Error('Timed out while waiting for FFmpeg output');
    throwIfWorkerAborted(signal);
    onProgress?.({ phase: 'download' });
    const output = await workerRequest(`${api}/${jobId}/output`, token, {}, signal);
    if (!output.headers.get('content-type')?.toLowerCase().includes('video/mp4')) throw new Error('Render worker did not return an MP4 file');
    const blob = await output.blob();
    if (!blob.size) throw new Error('Render worker returned an empty MP4 file');
    throwIfWorkerAborted(signal);
    outputDownloaded = true;
    return blob;
  } finally {
    if (jobId) await cleanup();
    if (!outputDownloaded && signal?.aborted) throwIfWorkerAborted(signal);
  }
}

/**
 * Browser-side real-time WebM fallback. MP4/H.264 is handled by renderSceneToMp4 above.
 */
function abortError(): Error {
  const error = new Error('Экспорт отменён');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function waitForFrame(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => window.setTimeout(resolve, delayMs));
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function exportSceneVideo(
  project: RimProject,
  sceneId: string,
  onProgress?: (frame: number, total: number) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  throwIfAborted(signal);
  if (typeof MediaRecorder === 'undefined' || typeof HTMLCanvasElement.prototype.captureStream !== 'function') {
    throw new Error('Этот браузер не поддерживает запись видео с холста. Попробуйте актуальный Chrome.');
  }
  const scene = project.scenes.find((candidate) => candidate.id === sceneId);
  if (!scene) throw new Error('Сцена не найдена');
  const { width, height, fps } = project.settings;
  validateBrowserRenderSettings(width, height, fps, scene.durationFrames);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Не удалось создать контекст рендеринга');

  let stream: MediaStream | undefined;
  let audioContext: AudioContext | undefined;
  let recorder: MediaRecorder | undefined;
  const audioSources: AudioBufferSourceNode[] = [];
  const scheduledAudio: Array<{ source: AudioBufferSourceNode; gain: GainNode; trackGain: GainNode; panner: StereoPannerNode; delaySeconds: number; offsetSeconds: number; durationSeconds: number; gainValue: number; trackGainValue: number; trackPan: number; clipPan: number; gainAutomation?: Array<{ frame: number; value: number }>; panAutomation?: Array<{ frame: number; value: number }>; startFrame: number; endFrame: number; fadeInSeconds: number; fadeOutSeconds: number }> = [];

  try {
    stream = canvas.captureStream(0);
    let videoTrack = stream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
    if (!videoTrack || typeof videoTrack.requestFrame !== 'function') {
      stream.getTracks().forEach((track) => track.stop());
      stream = canvas.captureStream(fps);
      videoTrack = stream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
    }
    if (!videoTrack) throw new Error('Браузер не создал видеодорожку для экспорта');

    const mixerTracks = scene.audioTracks ?? [];
    const hasSoloTrack = mixerTracks.some((track) => track.solo);
    const activeAudioClips = (scene.audioClips ?? []).filter((clip) => {
      const track = mixerTracks.find((candidate) => candidate.id === clip.trackId);
      return !clip.muted && !track?.muted && (!hasSoloTrack || Boolean(track?.solo));
    });
    if (activeAudioClips.length) {
      if (typeof AudioContext === 'undefined') throw new Error('Этот браузер не поддерживает Web Audio: экспорт с озвучкой невозможен.');
      audioContext = new AudioContext();
      await audioContext.resume();
      const destination = audioContext.createMediaStreamDestination();
      const master = audioContext.createDynamicsCompressor();
      master.threshold.value = -1; master.knee.value = 0; master.ratio.value = 12; master.attack.value = 0.003; master.release.value = 0.18;
      master.connect(destination);
      for (const clip of activeAudioClips) {
        const asset = project.assets?.find((candidate) => candidate.id === clip.assetId && candidate.category === 'audio' && candidate.mimeType === 'audio/wav');
        if (!asset) throw new Error('Аудиоклип ' + clip.id + ' ссылается на отсутствующий WAV-ресурс.');
        const binary = atob(asset.dataBase64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        const buffer = await audioContext.decodeAudioData(bytes.buffer.slice(0));
        throwIfAborted(signal);
        const sourceOffsetSeconds = ((clip.sourceStartFrame ?? 1) - 1) / fps;
        const clipDuration = Math.min(Math.max(0, buffer.duration - sourceOffsetSeconds), clip.durationFrames / fps);
        if (clipDuration <= 0) continue;
        const source = audioContext.createBufferSource();
        const gain = audioContext.createGain();
        const trackGain = audioContext.createGain();
        const panner = audioContext.createStereoPanner();
        const track = mixerTracks.find((candidate) => candidate.id === clip.trackId);
        panner.pan.value = Math.max(-1, Math.min(1, (clip.pan ?? 0) + (track?.pan ?? 0)));
        source.buffer = buffer;
        const fadeInSeconds = Math.min((clip.fadeInFrames ?? 0) / fps, clipDuration);
        const fadeOutSeconds = Math.min((clip.fadeOutFrames ?? 0) / fps, Math.max(0, clipDuration - fadeInSeconds));
        source.connect(panner);
        panner.connect(gain);
        gain.connect(trackGain);
        trackGain.connect(master);
        audioSources.push(source);
        scheduledAudio.push({
          source,
          gain,
          trackGain,
          panner,
          delaySeconds: (clip.startFrame - 1) / fps,
          offsetSeconds: sourceOffsetSeconds,
          durationSeconds: clipDuration,
          gainValue: clip.gain,
          trackGainValue: track?.gain ?? 1,
          trackPan: track?.pan ?? 0,
          clipPan: clip.pan ?? 0,
          gainAutomation: track?.gainAutomation,
          panAutomation: track?.panAutomation,
          startFrame: clip.startFrame,
          endFrame: clip.startFrame + clip.durationFrames,
          fadeInSeconds,
          fadeOutSeconds,
        });
      }
      const audioTrack = destination.stream.getAudioTracks()[0];
      if (!audioTrack) throw new Error('Web Audio не создал аудиодорожку для WebM.');
      stream.addTrack(audioTrack);
    }

    const audioMimeTypes = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    const videoMimeTypes = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    const candidates = activeAudioClips.length ? audioMimeTypes : videoMimeTypes;
    const mimeType = candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
    if (activeAudioClips.length && !mimeType) throw new Error('Браузер не поддерживает WebM с аудиокодеком Opus.');
    recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    const chunks: BlobPart[] = [];
    const result = new Promise<Blob>((resolve, reject) => {
      recorder!.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
      recorder!.onerror = () => reject(new Error('Ошибка кодирования видеопотока'));
      recorder!.onstop = () => {
        const blob = new Blob(chunks, { type: recorder!.mimeType || 'video/webm' });
        if (blob.size === 0) reject(new Error('Рендерер вернул пустой видеофайл'));
        else resolve(blob);
      };
    });
    void result.catch(() => {});
    const audioStartAt = audioContext ? audioContext.currentTime + 0.06 : 0;
    recorder.start(1000);
    for (const item of scheduledAudio) {
      const clipStartAt = audioStartAt + item.delaySeconds;
      const fadeOutAt = item.durationSeconds - item.fadeOutSeconds;
      scheduleAudioAutomation(item.trackGain.gain, item.gainAutomation, item.trackGainValue, item.startFrame, item.endFrame, item.startFrame, clipStartAt, fps, 0, 1, 0, 2);
      scheduleAudioAutomation(item.panner.pan, item.panAutomation, item.trackPan, item.startFrame, item.endFrame, item.startFrame, clipStartAt, fps, item.clipPan, 1, -1, 1);
      item.gain.gain.setValueAtTime(item.fadeInSeconds > 0 ? 0 : item.gainValue, clipStartAt);
      if (item.fadeInSeconds > 0) item.gain.gain.linearRampToValueAtTime(item.gainValue, clipStartAt + item.fadeInSeconds);
      if (item.fadeOutSeconds > 0) {
        if (fadeOutAt > 0) item.gain.gain.setValueAtTime(item.gainValue, clipStartAt + fadeOutAt);
        item.gain.gain.linearRampToValueAtTime(0, clipStartAt + item.durationSeconds);
      }
      item.source.start(clipStartAt, item.offsetSeconds, item.durationSeconds);
    }
    if (audioContext) await waitForFrame(60, signal);

    const frameDelay = 1000 / fps;
    for (let frame = 1; frame <= scene.durationFrames; frame += 1) {
      throwIfAborted(signal);
      renderSceneFrame(context, scene, width, height, frame, project.characters, project.settings.fps);
      videoTrack.requestFrame?.();
      onProgress?.(frame, scene.durationFrames);
      await waitForFrame(frameDelay, signal);
    }
    throwIfAborted(signal);
    recorder.stop();
    return await result;
  } catch (error) {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    throw error;
  } finally {
    audioSources.forEach((source) => { try { source.stop(); } catch { /* Source may already have ended. */ } });
    if (audioContext) await audioContext.close().catch(() => {});
    stream?.getTracks().forEach((track) => track.stop());
    canvas.width = 0;
    canvas.height = 0;
  }
}
