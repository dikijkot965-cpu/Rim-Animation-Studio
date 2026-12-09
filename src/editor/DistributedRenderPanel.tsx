import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RimProject } from '../core/types';
import { renderSceneFrame } from '../animation/videoExport';
import { createStudioRenderTransport } from '../storage/studioRenderTransport.mjs';

type Props = { project: RimProject; supabaseUrl: string; anonKey: string; accessToken: string };
const panel: CSSProperties = { marginTop: 12, padding: 12, border: '1px solid #46534a', borderRadius: 8, background: '#202922' };
const action: CSSProperties = { padding: '8px 12px', borderRadius: 6, border: '1px solid #627064', background: '#29352d', color: '#f1f5f1', cursor: 'pointer' };
const SEGMENT = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_FRAME_BYTES = 12 * 1024 * 1024;
const MAX_JOB_BYTES = 2 * 1024 * 1024 * 1024;
const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(new DOMException('Рендер отменён.', 'AbortError')); return; }
  const timer = window.setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
  const abort = () => { window.clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('Рендер отменён.', 'AbortError')); };
  signal.addEventListener('abort', abort, { once: true });
});
const pngBlob = (canvas: HTMLCanvasElement) => new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Не удалось закодировать PNG-кадр.')), 'image/png'));

export function DistributedRenderPanel({ project, supabaseUrl, anonKey, accessToken }: Props) {
  const [sceneId, setSceneId] = useState(project.scenes[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobTerminal, setJobTerminal] = useState(false);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState('Распределённый рендер использует приватное хранилище и очередь Supabase. Для выполнения нужен запущенный worker.');
  const [outputUrl, setOutputUrl] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const scene = useMemo(() => project.scenes.find(item => item.id === sceneId) ?? project.scenes[0], [project.scenes, sceneId]);
  useEffect(() => () => controllerRef.current?.abort(), []);
  const configured = /^https:\/\//i.test(supabaseUrl) && anonKey.length >= 20 && accessToken.length > 0;
  const transport = useMemo(() => {
    if (!configured) return null;
    try { return createStudioRenderTransport({ supabaseUrl, anonKey, accessToken }); }
    catch { return null; }
  }, [configured, supabaseUrl, anonKey, accessToken]);
  const authRef = useRef({ supabaseUrl, anonKey, accessToken });
  authRef.current = { supabaseUrl, anonKey, accessToken };
  const transportRef = useRef(transport);
  transportRef.current = transport;
  useEffect(() => { if (!accessToken) controllerRef.current?.abort(); }, [accessToken]);

  const uploadFrame = async (prefix: string, frame: number, blob: Blob, signal: AbortSignal) => {
    if (blob.size < 24 || blob.size > MAX_FRAME_BYTES) throw new Error(`PNG кадра ${frame} имеет недопустимый размер.`);
    const name = 'frame-' + String(frame).padStart(6, '0') + '.png';
    const path = prefix + '/' + name;
    const auth = authRef.current;
    const base = auth.supabaseUrl.replace(/\/$/, '');
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const response = await fetch(base + '/storage/v1/object/rim-render-artifacts/' + encoded, {
      method: 'POST',
      headers: { apikey: auth.anonKey, authorization: 'Bearer ' + auth.accessToken, 'content-type': 'image/png', 'cache-control': '3600' },
      body: blob, signal,
    });
    if (!response.ok) throw new Error(`Загрузка кадра ${frame} отклонена хранилищем (HTTP ${response.status}).`);
  };

  const start = async () => {
    const initialTransport = transportRef.current;
    if (busy || !initialTransport || !scene) return;
    const { width, height, fps } = project.settings;
    const frameCount = scene.durationFrames;
    if (!SEGMENT.test(project.id) || project.id.includes('..') || !SEGMENT.test(scene.id) || scene.id.includes('..')) {
      setStatus('ID проекта или сцены не соответствует безопасному формату очереди.'); return;
    }
    if (!Number.isInteger(width) || width < 2 || width > 3840 || width % 2 !== 0
      || !Number.isInteger(height) || height < 2 || height > 2160 || height % 2 !== 0
      || !Number.isInteger(fps) || fps < 1 || fps > 60
      || !Number.isInteger(frameCount) || frameCount < 1 || frameCount > 10800) {
      setStatus('Параметры рендера выходят за пределы очереди: 2–3840×2–2160 (чётные размеры), 1–60 FPS, до 10 800 кадров.'); return;
    }
    setBusy(true); setJobId(null); setJobTerminal(false); setOutputUrl(null); setProgress(0);
    const controller = new AbortController();
    controllerRef.current = controller;
    let uploadPrefix: string | null = null;
    let expectedFrameCount = 0;
    let enqueueAttempted = false;
    try {
      const userId = initialTransport.userId;
      const runId = crypto.randomUUID();
      const prefix = userId + '/' + project.id + '/' + scene.id + '/' + runId;
      uploadPrefix = prefix;
      expectedFrameCount = frameCount;
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('Браузер не создал Canvas 2D context.');
      let totalBytes = 0;
      for (let frame = 1; frame <= frameCount; frame += 1) {
        if (controller.signal.aborted) throw new DOMException('Рендер отменён.', 'AbortError');
        renderSceneFrame(context, scene, width, height, frame, project.characters);
        const blob = await pngBlob(canvas);
        totalBytes += blob.size;
        if (totalBytes > MAX_JOB_BYTES) throw new Error('Последовательность PNG превысила лимит 2 GiB.');
        await uploadFrame(prefix, frame, blob, controller.signal);
        setProgress(Math.round(frame / frameCount * 45));
        setStatus(`Подготовка кадров: ${frame}/${frameCount} загружено в приватное хранилище.`);
      }
      if (controller.signal.aborted) throw new DOMException('Рендер отменён.', 'AbortError');
      const currentTransport = transportRef.current;
      if (!currentTransport) throw new Error('Supabase-сессия завершена. Войдите повторно.');
      enqueueAttempted = true;
      const queued = await currentTransport.enqueue({
        projectId: project.id, sceneId: scene.id, idempotencyKey: 'render-' + runId,
        payload: { width, height, fps, frameCount, inputPrefix: prefix, outputPrefix: prefix + '/output', maxOutputBytes: MAX_JOB_BYTES },
        priority: 0, maxAttempts: 3,
      });
      const queuedId = queued.job.id;
      setJobId(queuedId);
      if (controller.signal.aborted) {
        try {
          await currentTransport.cancel(queuedId);
          setJobTerminal(true);
          throw new DOMException('Рендер отменён.', 'AbortError');
        } catch (cancelError) {
          if (cancelError instanceof DOMException && cancelError.name === 'AbortError') throw cancelError;
          throw new Error('Задание ' + queuedId + ' принято, но отмену не удалось подтвердить: ' + (cancelError instanceof Error ? cancelError.message : String(cancelError)));
        }
      }
      setStatus('Задание принято очередью. Ожидание распределённого worker…');
      for (let attempt = 0; attempt < 720; attempt += 1) {
        const current = (await (transportRef.current ?? currentTransport).get(queuedId, { signal: controller.signal })).job;
        setProgress(45 + Math.round(Number(current.progress || 0) * 0.54));
        setStatus(`Задание ${current.status}: ${Math.round(Number(current.progress || 0))}% · попытка ${current.attempts}/${current.max_attempts}`);
        if (current.status === 'failed') { setJobTerminal(true); throw new Error(current.error_message || current.error_code || 'Worker завершил задание с ошибкой.'); }
        if (current.status === 'cancelled') { setJobTerminal(true); throw new Error('Рендер отменён.'); }
        if (current.status === 'succeeded') {
          setJobTerminal(true);
          const result = current.result as Record<string, unknown> | null;
          const path = result?.path;
          if (result?.bucket !== 'rim-render-artifacts' || typeof path !== 'string' || !path.startsWith(prefix + '/output/')) {
            throw new Error('Worker вернул некорректный путь результата; загрузка заблокирована.');
          }
          const encoded = path.split('/').map(encodeURIComponent).join('/');
          const auth = authRef.current;
          const signed = await fetch(auth.supabaseUrl.replace(/\/$/, '') + '/storage/v1/object/sign/rim-render-artifacts/' + encoded, {
            method: 'POST', headers: { apikey: auth.anonKey, authorization: 'Bearer ' + auth.accessToken, 'content-type': 'application/json' },
            body: JSON.stringify({ expiresIn: 3600 }),
          });
          const signedBody = await signed.json().catch(() => ({}));
          if (!signed.ok || typeof signedBody.signedURL !== 'string') throw new Error('MP4 готов, но Supabase не выдал временную ссылку на результат.');
          setOutputUrl(new URL(signedBody.signedURL, auth.supabaseUrl).href);
          setProgress(100); setStatus('Рендер завершён. MP4 сохранён в приватном bucket; ссылка действует 1 час.');
          return;
        }
        await delay(2500, controller.signal);
      }
      throw new Error('Ожидание worker превысило 30 минут. Задание осталось в очереди; обновите статус позже.');
    } catch (error) {
      const message = error instanceof DOMException && error.name === 'AbortError'
        ? 'Подготовка или ожидание распределённого рендера остановлены.'
        : 'Распределённый рендер: ' + (error instanceof Error ? error.message : String(error));
      if (!enqueueAttempted && uploadPrefix && expectedFrameCount > 0) {
        try {
          const cleanupTransport = transportRef.current ?? initialTransport;
          await cleanupTransport.removeSourceFrames({ projectId: project.id, sceneId: scene.id, prefix: uploadPrefix, frameCount: expectedFrameCount });
          setStatus(message + ' Частично загруженные PNG удалены из приватного Storage.');
        } catch (cleanupError) {
          setStatus(message + ' Не удалось удалить все частичные PNG: ' + (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)) + '. Файлы остались в приватном Storage.');
        }
      } else {
        setStatus(message);
      }
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      setBusy(false);
    }
  };

  const cancel = async () => {
    const controller = controllerRef.current;
    const currentTransport = transportRef.current;
    if (!controller && !(currentTransport && jobId)) return;
    controller?.abort();
    if (currentTransport && jobId) {
      try {
        const result = await currentTransport.cancel(jobId);
        setJobTerminal(!['queued', 'leased', 'running'].includes(result.job.status));
        setStatus('Запрос отмены задания принят: ' + result.job.status + '. Остановка локальной подготовки…');
      } catch (error) {
        setStatus('Не удалось подтвердить отмену задания: ' + (error instanceof Error ? error.message : String(error)));
      }
    } else if (controller) {
      setStatus('Останавливается подготовка кадров…');
    }
  };

  return <section style={panel} aria-label="Распределённый рендер Supabase">
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
      <strong style={{ fontSize: 13 }}>DISTRIBUTED RENDER · SUPABASE</strong>
      <span style={{ fontSize: 11, color: '#aebbb1' }}>{widthLabel(project.settings.width, project.settings.height, project.settings.fps)}</span>
    </div>
    <label style={{ display: 'grid', gap: 4, marginTop: 9, fontSize: 11, color: '#bdc9bf' }}>Сцена
      <select value={scene?.id ?? ''} onChange={event => setSceneId(event.target.value)} disabled={busy || project.scenes.length === 0} style={{ ...action, textAlign: 'left' }}>
        {project.scenes.map(item => <option key={item.id} value={item.id}>{item.name} · {item.durationFrames} кадров</option>)}
      </select>
    </label>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 9 }}>
      <button style={action} onClick={busy ? cancel : start} disabled={!busy && (!configured || !scene || !transport)}>{busy ? 'Остановить подготовку / отменить' : 'Сформировать кадры и поставить в очередь'}</button>
      {!busy && jobId && transport && !jobTerminal && <button style={action} onClick={cancel}>Отменить активное задание</button>}
      {outputUrl && <a href={outputUrl} target="_blank" rel="noreferrer" style={{ ...action, textDecoration: 'none' }}>Открыть MP4</a>}
    </div>
    <div role="status" aria-live="polite" style={{ fontSize: 12, color: '#c3cec5', marginTop: 9 }}>{status}</div>
    <div style={{ height: 5, background: '#111713', borderRadius: 8, overflow: 'hidden', marginTop: 8 }}><div style={{ width: progress + '%', height: '100%', background: '#86bd91', transition: 'width .2s' }}/></div>
    {jobId && <small style={{ display: 'block', marginTop: 6, color: '#91a096', fontSize: 10 }}>Job ID: {jobId}</small>}
    {!configured && <small style={{ display: 'block', marginTop: 6, color: '#d8b77c', fontSize: 11 }}>Сначала войдите в Supabase Auth в блоке Cloud Project Sync.</small>}
    <small style={{ display: 'block', marginTop: 7, color: '#91a096', fontSize: 10 }}>Кадры загружаются последовательно, без накопления всей последовательности в RAM. Нужен активный worker; секрет service_role в браузер не передаётся.</small>
  </section>;
}

function widthLabel(width: number, height: number, fps: number) { return width + '×' + height + ' · ' + fps + ' FPS'; }
