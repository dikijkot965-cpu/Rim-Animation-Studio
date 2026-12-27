import { useEffect, useMemo, useState } from "react";
import { AudioLines, Download, LoaderCircle, Trash2, Volume2, X } from "lucide-react";
import type { AudioAutomationPoint, AudioClip, AudioTrack, RimProject, Scene, StudioAsset } from "../core/types";
import type { VisemeKeyframe } from "../audio/visemeTimeline.mjs";
import { downloadBlob } from "../storage/projectStore";
import { RUSSIAN_VOICE_PROFILES, synthesizeRussianVoiceover, type RussianVoiceId } from "../audio/piperRuntime";
import { exportSceneAudioWav } from "../audio/audioExport";
import { pcmWavDurationFrames, pcmWavWaveformPeaks } from "../audio/wavMetadata.mjs";
import { decodeAudioFileToWav } from "../audio/audioImport.mjs";
import { buildVoiceDuckingAutomation } from "../audio/audioDucking.mjs";

type Props = {
  project: RimProject;
  scene: Scene;
  frame: number;
  lipSyncTargetName?: string;
  defaultVoiceId?: RussianVoiceId;
  onClose: () => void;
  onAddAudio: (blob: Blob, text: string, voiceId?: RussianVoiceId, visemes?: VisemeKeyframe[]) => Promise<void>;
  onRemoveAudio: (assetId: string) => void;
  onUpdateAudioClip: (clipId: string, patch: Partial<Pick<AudioClip, "gain" | "muted" | "fadeInFrames" | "fadeOutFrames" | "pan" | "sourceStartFrame" | "durationFrames" | "trackId">>) => void;
  onSplitAudioClip: (clipId: string) => void;
  onDuplicateAudioClip: (clipId: string) => void;
  onRemoveAudioClip: (clipId: string) => void;
  onAddAudioTrack: () => void;
  onUpdateAudioTrack: (trackId: string, patch: Partial<AudioTrack>) => void;
  onRemoveAudioTrack: (trackId: string) => void;
};

const AUDIO_EFFECT_PRESETS = {
  clean: { lowDb: 0, midDb: 0, highDb: 0, midHz: 1200, compressorThreshold: 0, compressorRatio: 1, delayMs: 0, delayFeedback: 0, delayMix: 0, reverbMix: 0 },
  voice: { lowDb: 2, midDb: 3, highDb: 2, midHz: 2800, compressorThreshold: -20, compressorRatio: 3, delayMs: 0, delayFeedback: 0, delayMix: 0, reverbMix: 0.08 },
  radio: { lowDb: -4, midDb: 5, highDb: -7, midHz: 1700, compressorThreshold: -24, compressorRatio: 5, delayMs: 0, delayFeedback: 0, delayMix: 0, reverbMix: 0 },
  room: { lowDb: 0, midDb: 0, highDb: -1, midHz: 1200, compressorThreshold: -8, compressorRatio: 2, delayMs: 45, delayFeedback: 0.08, delayMix: 0.08, reverbMix: 0.22 },
  hall: { lowDb: 1, midDb: -1, highDb: 2, midHz: 1800, compressorThreshold: -8, compressorRatio: 2, delayMs: 120, delayFeedback: 0.16, delayMix: 0.14, reverbMix: 0.48 },
} as const;

function upsertAutomationPoint(points: AudioAutomationPoint[] | undefined, frame: number, value: number): AudioAutomationPoint[] {
  return [...(points ?? []).filter(point => point.frame !== frame), { frame, value }].sort((a, b) => a.frame - b.frame);
}

function removeAutomationPoint(points: AudioAutomationPoint[] | undefined, frame: number): AudioAutomationPoint[] {
  return (points ?? []).filter(point => point.frame !== frame);
}

function moveAutomationPoint(points: AudioAutomationPoint[] | undefined, oldFrame: number, newFrame: number, value: number): AudioAutomationPoint[] {
  return [...(points ?? []).filter(point => point.frame !== oldFrame && point.frame !== newFrame), { frame: newFrame, value }].sort((a, b) => a.frame - b.frame);
}

function AutomationGraph({ points, durationFrames, minimum, maximum, label }: { points: AudioAutomationPoint[] | undefined; durationFrames: number; minimum: number; maximum: number; label: string }) {
  if (!points?.length) return <div className="voiceover-automation-empty">Ключей пока нет · добавьте точку на текущем кадре</div>;
  const sorted = [...points].sort((a, b) => a.frame - b.frame);
  const x = (frame: number) => 12 + ((frame - 1) / Math.max(1, durationFrames - 1)) * 576;
  const y = (value: number) => 48 - ((value - minimum) / (maximum - minimum)) * 36;
  const polyline = sorted.map(point => `${x(point.frame)},${y(point.value)}`).join(" ");
  return <svg className="voiceover-automation-graph" viewBox="0 0 600 60" role="img" aria-label={label}><line x1="12" y1="12" x2="588" y2="12"/><line x1="12" y1="30" x2="588" y2="30"/><line x1="12" y1="48" x2="588" y2="48"/><polyline points={polyline}/>{sorted.map(point => <circle key={point.frame} cx={x(point.frame)} cy={y(point.value)} r="3.5"><title>Кадр {point.frame}: {point.value.toFixed(2)}</title></circle>)}</svg>;
}

function assetBlob(asset: StudioAsset): Blob {
  const binary = atob(asset.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes.buffer as ArrayBuffer], { type: asset.mimeType });
}

function waveformPeaks(asset: StudioAsset): number[] {
  try {
    return pcmWavWaveformPeaks(asset.dataBase64, 72);
  } catch {
    // Invalid metadata is shown as silence, never as a fabricated waveform.
    return Array.from({ length: 72 }, () => 0);
  }
}

export function VoiceoverPanel({ project, scene, frame, lipSyncTargetName, defaultVoiceId, onClose, onAddAudio, onRemoveAudio, onUpdateAudioClip, onSplitAudioClip, onDuplicateAudioClip, onRemoveAudioClip, onAddAudioTrack, onUpdateAudioTrack, onRemoveAudioTrack }: Props) {
  const [text, setText] = useState("");
  const [lengthScale, setLengthScale] = useState(1);
  const [voiceId, setVoiceId] = useState<RussianVoiceId>(defaultVoiceId ?? "ru_RU-ruslan-medium");
  useEffect(() => {
    const profile = RUSSIAN_VOICE_PROFILES.find(item => item.id === defaultVoiceId);
    setVoiceId(profile?.id ?? "ru_RU-ruslan-medium");
  }, [defaultVoiceId]);
  const selectedVoice = RUSSIAN_VOICE_PROFILES.find(profile => profile.id === voiceId) ?? RUSSIAN_VOICE_PROFILES[0];
  const [busy, setBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [status, setStatus] = useState("Голосовая модель загружается только при первом синтезе и затем хранится локально.");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [previewText, setPreviewText] = useState("");
  const [previewAdded, setPreviewAdded] = useState(false);
  const [previewVisemes, setPreviewVisemes] = useState<VisemeKeyframe[]>([]);
  const [duckingSources, setDuckingSources] = useState<Record<string, string>>({});
  const [duckDb, setDuckDb] = useState(-12);
  const [error, setError] = useState("");
  const sceneAssets = useMemo(() => {
    const ids = new Set(scene.assetIds ?? []);
    return (project.assets ?? []).filter(asset => ids.has(asset.id) && asset.category === "audio" && asset.mimeType === "audio/wav");
  }, [project.assets, scene.assetIds]);
  const waveforms = useMemo(() => new Map(sceneAssets.map(asset => [asset.id, waveformPeaks(asset)])), [sceneAssets]);
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  const exportMix = async () => {
    setExportBusy(true);
    setError("");
    try {
      const wav = await exportSceneAudioWav(project, scene.id, { onProgress: setStatus });
      const safeName = scene.name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "scene";
      downloadBlob(wav, safeName + "-mix.wav");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus("Сведение не выполнено");
    } finally { setExportBusy(false); }
  };

  const exportStem = async (track: AudioTrack) => {
    setExportBusy(true);
    setError("");
    try {
      const wav = await exportSceneAudioWav(project, scene.id, { trackId: track.id, onProgress: setStatus });
      const safeName = scene.name.replace(/[\\\\/:*?"<>|]+/g, "-").trim() || "scene";
      const trackName = track.name.replace(/[\\\\/:*?"<>|]+/g, "-").trim() || "track";
      downloadBlob(wav, safeName + "-" + trackName + "-stem.wav");
      setStatus("Stem экспортирован · " + track.name);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus("Stem не экспортирован");
    } finally { setExportBusy(false); }
  };

  const generateDucking = (targetTrack: AudioTrack, voiceTrackId: string) => {
    if (!voiceTrackId) return;
    const replaceExisting = Boolean(targetTrack.gainAutomation?.length);
    if (replaceExisting && !window.confirm("На дорожке уже есть автоматизация громкости. Заменить всю кривую автоматически рассчитанными ключами ducking?")) return;
    try {
      const result = buildVoiceDuckingAutomation({
        scene,
        voiceTrackId,
        targetTrackId: targetTrack.id,
        duckDb,
        attackFrames: 3,
        releaseFrames: 10,
        replaceExisting,
      });
      onUpdateAudioTrack(targetTrack.id, { gainAutomation: result.points });
      setStatus("Ducking готов · " + result.mergedSpeechRegions + " речевых интервалов · " + duckDb + " dB · " + targetTrack.name);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus("Автоматизация ducking не создана");
    }
  };

  const importAudio = async (file?: File) => {
    if (!file) return;
    setImportBusy(true);
    setError("");
    setStatus("Импорт аудио · декодирование и подготовка WAV…");
    try {
      const wav = await decodeAudioFileToWav(file);
      await onAddAudio(wav, "Импорт: " + file.name);
      setStatus("Аудиофайл импортирован в текущую сцену · " + file.name);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus("Импорт аудио не выполнен");
    } finally {
      setImportBusy(false);
    }
  };

  const generate = async () => {
    setBusy(true);
    setError("");
    setStatus("Подготовка локальной модели…");
    try {
      const result = await synthesizeRussianVoiceover(text, {
        lengthScale,
        voiceId,
        fps: project.settings.fps,
        onProgress: setStatus,
      });
      const url = URL.createObjectURL(result.wav);
      setPreviewBlob(result.wav);
      setPreviewText(text.trim());
      setPreviewVisemes(result.visemeKeyframes);
      setPreviewAdded(false);
      setPreviewUrl(current => { if (current) URL.revokeObjectURL(current); return url; });
      setStatus("Предпрослушивание готово: " + result.durationSeconds.toFixed(1) + " с · " + Math.round(result.wav.size / 1024) + " KiB · viseme-ключей: " + result.visemeKeyframes.length + " (оценка) · персонаж: " + (lipSyncTargetName ?? "не выбран"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus("Озвучка не создана");
    } finally {
      setBusy(false);
    }
  };

  const addPreviewToProject = async () => {
    if (!previewBlob || !previewText) return;
    setBusy(true);
    setError("");
    try {
      await onAddAudio(previewBlob, previewText, voiceId, previewVisemes);
      setPreviewAdded(true);
      setStatus("Готово: реплика добавлена в проект на кадре " + frame);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus("Не удалось добавить реплику в проект");
    } finally {
      setBusy(false);
    }
  };

  return <div className="studio-modal-title voiceover-panel" role="dialog" aria-modal="true" aria-label="Локальная озвучка сцены">
    <div className="voiceover-heading">
      <div><span>RIM STUDIO · OFFLINE AUDIO</span><h2><AudioLines size={20}/> Озвучка сцены</h2><p>Локальный Piper · 4 русских голоса · WAV · без платного API и облачного синтеза</p></div>
      <button onClick={onClose} aria-label="Закрыть"><X size={18}/></button>
    </div>
    <div className="voiceover-body">
      <div className="voiceover-engine-status"><span className="voiceover-status-dot"/><span>{status} · позиция вставки: кадр {frame}</span></div>
      <label className="voiceover-field">Текст реплики
        <textarea value={text} onChange={event => setText(event.target.value)} rows={5} maxLength={1200} placeholder="Введите реплику персонажа на русском языке…"/>
        <small>{text.length} / 1 200 символов</small>
      </label>
      <label className="voiceover-field">Голосовой профиль
        <select value={voiceId} onChange={event => setVoiceId(event.target.value as RussianVoiceId)} disabled={busy || exportBusy || importBusy}>{RUSSIAN_VOICE_PROFILES.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}</select>
        <small>Модель выбранного голоса загружается один раз и сохраняется локально.</small>
      </label>
      <label className="voiceover-field">Темп речи · {lengthScale.toFixed(2)}×
        <input type="range" min="0.65" max="1.5" step="0.05" value={lengthScale} onChange={event => setLengthScale(Number(event.target.value))}/>
      </label>
      <div className="voiceover-import-row"><label className="voiceover-import-button">＋ Импорт аудио (WAV / MP3 / OGG)<input type="file" accept="audio/wav,audio/x-wav,audio/mpeg,audio/mp3,audio/ogg,audio/*" disabled={importBusy || busy || exportBusy} onChange={event => { const file = event.target.files?.[0]; void importAudio(file); event.currentTarget.value = ""; }}/></label>{importBusy && <span>Подготовка файла…</span>}</div>
      <div className="voiceover-model-note"><Volume2 size={16}/><span>{selectedVoice.label} · Piper medium · модель около 63 MB. Каждый профиль загружается по запросу и кешируется отдельно; в памяти вкладки одновременно держится только выбранная модель.</span></div>
      {error && <div className="voiceover-error" role="alert">{error}</div>}
      {previewUrl && <div className="voiceover-preview"><strong>Предпрослушивание · {selectedVoice.label} · {previewText.slice(0, 90)}{previewText.length > 90 ? "…" : ""}</strong><audio controls src={previewUrl}/><button onClick={() => previewBlob && downloadBlob(previewBlob, "voiceover.wav")} disabled={!previewBlob}><Download size={14}/>Скачать WAV</button><button onClick={addPreviewToProject} disabled={!previewBlob || previewAdded || busy || exportBusy}><AudioLines size={14}/>{previewAdded ? "Уже добавлено в проект" : "Добавить в проект · кадр " + frame}</button></div>}
      <button className="voiceover-mix-export" onClick={exportMix} disabled={exportBusy || busy || importBusy || !(scene.audioClips ?? []).some(clip => !clip.muted)}>{exportBusy ? <><LoaderCircle size={15} className="voiceover-spinner"/> Сведение WAV…</> : <><Download size={15}/> Свести все клипы в Stereo WAV</>}</button>
      <button className="voiceover-generate" onClick={generate} disabled={busy || exportBusy || importBusy || !text.trim()}>
        {busy ? <><LoaderCircle size={16} className="voiceover-spinner"/> Генерация…</> : <><AudioLines size={16}/> Создать предпрослушивание</>}
      </button>
      <div className="voiceover-mixer"><div className="voiceover-library-title">МИКШЕР ДОРОЖЕК <small>{(scene.audioTracks ?? []).length}/16</small><button onClick={onAddAudioTrack} disabled={(scene.audioTracks ?? []).length >= 16}>+ Дорожка</button></div>{(scene.audioTracks ?? []).map(track => <div className="voiceover-track" key={track.id}><label className="voiceover-track-name">Имя <input aria-label="Название аудиодорожки" value={track.name} maxLength={80} onChange={event => onUpdateAudioTrack(track.id, { name: event.target.value || "Дорожка" })}/></label><label>Шина · {Math.round(track.gain * 100)}% <input aria-label="Громкость аудиодорожки" type="range" min="0" max="2" step="0.05" value={track.gain} onChange={event => onUpdateAudioTrack(track.id, { gain: Number(event.target.value) })}/></label><label>Панорама · {Math.round(track.pan * 100)}% <input aria-label="Панорама аудиодорожки" type="range" min="-1" max="1" step="0.05" value={track.pan} onChange={event => onUpdateAudioTrack(track.id, { pan: Number(event.target.value) })}/></label><label className="voiceover-mute"><input type="checkbox" checked={track.muted} onChange={event => onUpdateAudioTrack(track.id, { muted: event.target.checked })}/> Mute</label><label className="voiceover-mute"><input type="checkbox" checked={track.solo} onChange={event => onUpdateAudioTrack(track.id, { solo: event.target.checked })}/> Solo</label><div className="voiceover-automation"><div className="voiceover-automation-head"><strong>АВТОМАТИЗАЦИЯ</strong><label className="voiceover-ducking-control">Ducking · {duckDb} dB <input aria-label={"Глубина ducking для " + track.name} type="range" min="-36" max="-3" step="1" value={duckDb} onChange={event => setDuckDb(Number(event.target.value))}/></label><label className="voiceover-ducking-control">Речь <select aria-label={"Речевая дорожка для " + track.name} value={duckingSources[track.id] ?? (scene.audioTracks ?? []).find(candidate => candidate.id !== track.id && !candidate.muted)?.id ?? ""} onChange={event => setDuckingSources(current => ({ ...current, [track.id]: event.target.value }))}><option value="">Не выбрана</option>{(scene.audioTracks ?? []).filter(candidate => candidate.id !== track.id).map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}</select></label><button onClick={() => generateDucking(track, duckingSources[track.id] ?? (scene.audioTracks ?? []).find(candidate => candidate.id !== track.id && !candidate.muted)?.id ?? "")} disabled={busy || exportBusy || !(scene.audioClips ?? []).some(clip => clip.trackId === (duckingSources[track.id] ?? (scene.audioTracks ?? []).find(candidate => candidate.id !== track.id && !candidate.muted)?.id ?? "") && !clip.muted)}>Автоприглушение музыки</button><button onClick={() => exportStem(track)}  disabled={exportBusy || busy}>Экспорт Stem WAV</button><button onClick={() => onRemoveAudioTrack(track.id)} title="Удалить дорожку; клипы останутся в проекте без маршрутизации">Удалить дорожку</button><button onClick={() => onUpdateAudioTrack(track.id, { gainAutomation: upsertAutomationPoint(track.gainAutomation, frame, track.gain) })}>+ Ключ громкости · кадр {frame}</button><button onClick={() => onUpdateAudioTrack(track.id, { panAutomation: upsertAutomationPoint(track.panAutomation, frame, track.pan) })}>+ Ключ панорамы · кадр {frame}</button></div><div className="voiceover-automation-lane"><span>ГРОМКОСТЬ</span><AutomationGraph points={track.gainAutomation} durationFrames={scene.durationFrames} minimum={0} maximum={2} label="Кривая автоматизации громкости"/></div><div className="voiceover-automation-lane"><span>ПАНОРАМА</span><AutomationGraph points={track.panAutomation} durationFrames={scene.durationFrames} minimum={-1} maximum={1} label="Кривая автоматизации панорамы"/></div><div className="voiceover-effects-rack"><strong>FX · ОБРАБОТКА ДОРОЖКИ</strong><div className="voiceover-effects-presets">{([["clean","Чистый"],["voice","Речь"],["radio","Радио"],["room","Комната"],["hall","Зал"]] as const).map(([key,label]) => <button type="button" key={key} onClick={() => onUpdateAudioTrack(track.id, { effects: { ...AUDIO_EFFECT_PRESETS[key] } })}>{label}</button>)}</div><div className="voiceover-effects-grid">
<label>Низ · {Number(track.effects?.lowDb ?? 0).toFixed(0)} dB<input aria-label="Эквалайзер низкие частоты" type="range" min="-18" max="18" step="1" value={track.effects?.lowDb ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, lowDb: Number(event.target.value) } })}/></label>
<label>Середина · {Number(track.effects?.midDb ?? 0).toFixed(0)} dB<input aria-label="Эквалайзер средние частоты" type="range" min="-18" max="18" step="1" value={track.effects?.midDb ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, midDb: Number(event.target.value) } })}/></label>
<label>Верх · {Number(track.effects?.highDb ?? 0).toFixed(0)} dB<input aria-label="Эквалайзер высокие частоты" type="range" min="-18" max="18" step="1" value={track.effects?.highDb ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, highDb: Number(event.target.value) } })}/></label>
<label>Частота середины · {Math.round(track.effects?.midHz ?? 1200)} Hz<input aria-label="Частота эквалайзера" type="range" min="200" max="8000" step="100" value={track.effects?.midHz ?? 1200} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, midHz: Number(event.target.value) } })}/></label>
<label>Компрессия · {Number(track.effects?.compressorRatio ?? 1).toFixed(1)}:1<input aria-label="Соотношение компрессии" type="range" min="1" max="12" step="0.5" value={track.effects?.compressorRatio ?? 1} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, compressorRatio: Number(event.target.value) } })}/></label>
<label>Порог · {Math.round(track.effects?.compressorThreshold ?? 0)} dB<input aria-label="Порог компрессора" type="range" min="-48" max="0" step="1" value={track.effects?.compressorThreshold ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, compressorThreshold: Number(event.target.value) } })}/></label>
<label>Delay · {Math.round(track.effects?.delayMs ?? 0)} ms<input aria-label="Задержка Delay" type="range" min="0" max="700" step="10" value={track.effects?.delayMs ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, delayMs: Number(event.target.value) } })}/></label>
<label>Feedback · {Math.round((track.effects?.delayFeedback ?? 0) * 100)}%<input aria-label="Обратная связь Delay" type="range" min="0" max="0.75" step="0.05" value={track.effects?.delayFeedback ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, delayFeedback: Number(event.target.value) } })}/></label>
<label>Delay mix · {Math.round((track.effects?.delayMix ?? 0) * 100)}%<input aria-label="Микс Delay" type="range" min="0" max="1" step="0.05" value={track.effects?.delayMix ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, delayMix: Number(event.target.value) } })}/></label>
<label>Reverb · {Math.round((track.effects?.reverbMix ?? 0) * 100)}%<input aria-label="Микс Reverb" type="range" min="0" max="1" step="0.05" value={track.effects?.reverbMix ?? 0} onChange={event => onUpdateAudioTrack(track.id, { effects: { ...track.effects, reverbMix: Number(event.target.value) } })}/></label>
</div></div>{(track.gainAutomation ?? []).map(point => <div className="voiceover-automation-point" key={"gain-"+point.frame}><strong>G</strong><label>Кадр <input type="number" min="1" max={scene.durationFrames} value={point.frame} onChange={event => onUpdateAudioTrack(track.id, { gainAutomation: moveAutomationPoint(track.gainAutomation, point.frame, Math.max(1, Math.min(scene.durationFrames, Number(event.target.value) || 1)), point.value) })}/></label><label>Значение · {point.value.toFixed(2)} <input type="range" min="0" max="2" step="0.01" value={point.value} onChange={event => onUpdateAudioTrack(track.id, { gainAutomation: upsertAutomationPoint(track.gainAutomation, point.frame, Number(event.target.value)) })}/></label><button aria-label="Удалить ключ громкости" onClick={() => onUpdateAudioTrack(track.id, { gainAutomation: removeAutomationPoint(track.gainAutomation, point.frame) })}>×</button></div>)}{(track.panAutomation ?? []).map(point => <div className="voiceover-automation-point" key={"pan-"+point.frame}><strong>P</strong><label>Кадр <input type="number" min="1" max={scene.durationFrames} value={point.frame} onChange={event => onUpdateAudioTrack(track.id, { panAutomation: moveAutomationPoint(track.panAutomation, point.frame, Math.max(1, Math.min(scene.durationFrames, Number(event.target.value) || 1)), point.value) })}/></label><label>Значение · {point.value.toFixed(2)} <input type="range" min="-1" max="1" step="0.01" value={point.value} onChange={event => onUpdateAudioTrack(track.id, { panAutomation: upsertAutomationPoint(track.panAutomation, point.frame, Number(event.target.value)) })}/></label><button aria-label="Удалить ключ панорамы" onClick={() => onUpdateAudioTrack(track.id, { panAutomation: removeAutomationPoint(track.panAutomation, point.frame) })}>×</button></div>)}</div></div>)}</div>
      <div className="voiceover-library">
        <div className="voiceover-library-title">ОЗВУЧКА ТЕКУЩЕЙ СЦЕНЫ <small>{sceneAssets.length}</small></div>
        {sceneAssets.length === 0 && <p className="empty-hint">В этой сцене пока нет аудиореплик.</p>}
        {sceneAssets.map(asset => {
          const url = "data:audio/wav;base64," + asset.dataBase64;
          const clips = (scene.audioClips ?? []).filter(item => item.assetId === asset.id);
          const sourceFrames = (() => {
            try { return pcmWavDurationFrames(asset.dataBase64, project.settings.fps); }
            catch { return Math.max(1, ...clips.map(clip => clip.durationFrames)); }
          })();
          return <div className="voiceover-asset" key={asset.id}>
            <div><strong>{asset.name}</strong><small>{asset.bytes.toLocaleString("ru-RU")} байт · {clips.length} клип(ов) · {asset.description.slice(0, 70)}</small></div>
            <div className="voiceover-waveform" role="img" aria-label="Форма волны аудиореплики">{(waveforms.get(asset.id) ?? []).map((peak, index) => <span key={index} style={{ height: `${Math.max(5, peak * 100)}%` }}/>)}</div>
            <audio controls src={url}/>
            <button onClick={() => downloadBlob(assetBlob(asset), asset.name)} title="Скачать WAV"><Download size={14}/></button>
            <button onClick={() => onRemoveAudio(asset.id)} title="Удалить аудиоресурс и все его клипы"><Trash2 size={14}/></button>
            {clips.map(clip => <div className="voiceover-clip-controls" key={clip.id}>
              <strong className="voiceover-clip-title">Клип · кадры {clip.startFrame}–{clip.startFrame + clip.durationFrames - 1} · источник с кадра {clip.sourceStartFrame ?? 1}</strong>
              <label>Начало источника · {clip.sourceStartFrame ?? 1} <input aria-label="Начало исходного аудио" type="range" min="1" max={Math.max(1, sourceFrames - clip.durationFrames + 1)} step="1" value={clip.sourceStartFrame ?? 1} onChange={event => onUpdateAudioClip(clip.id, { sourceStartFrame: Number(event.target.value) })}/></label>
              <label>Длительность · {clip.durationFrames} кадров <input aria-label="Длительность аудиоклипа" type="range" min="1" max={Math.max(1, sourceFrames - (clip.sourceStartFrame ?? 1) + 1)} step="1" value={clip.durationFrames} onChange={event => onUpdateAudioClip(clip.id, { durationFrames: Number(event.target.value), fadeInFrames: Math.min(clip.fadeInFrames ?? 0, Number(event.target.value)), fadeOutFrames: Math.min(clip.fadeOutFrames ?? 0, Number(event.target.value) - (clip.fadeInFrames ?? 0)) })}/></label>
              <label>Шина <select aria-label="Аудиошина клипа" value={clip.trackId ?? ""} onChange={event => onUpdateAudioClip(clip.id, { trackId: event.target.value || undefined })}><option value="">Без шины</option>{(scene.audioTracks ?? []).map(track => <option key={track.id} value={track.id}>{track.name}</option>)}</select></label>
              <label>Громкость · {Math.round(clip.gain * 100)}% <input aria-label="Громкость аудиоклипа" type="range" min="0" max="2" step="0.05" value={clip.gain} onChange={event => onUpdateAudioClip(clip.id, { gain: Number(event.target.value) })}/></label>
              <label>Панорама · {Math.round((clip.pan ?? 0) * 100)}% <input aria-label="Стереопанорама аудиоклипа" type="range" min="-1" max="1" step="0.05" value={clip.pan ?? 0} onChange={event => onUpdateAudioClip(clip.id, { pan: Number(event.target.value) })}/></label>
              <label className="voiceover-mute"><input type="checkbox" checked={clip.muted ?? false} onChange={event => onUpdateAudioClip(clip.id, { muted: event.target.checked })}/> Без звука</label>
              <label>Плавное начало · {clip.fadeInFrames ?? 0} кадров <input aria-label="Длительность плавного входа" type="range" min="0" max={Math.min(120, clip.durationFrames)} step="1" value={clip.fadeInFrames ?? 0} onChange={event => onUpdateAudioClip(clip.id, { fadeInFrames: Number(event.target.value), fadeOutFrames: Math.min(clip.fadeOutFrames ?? 0, clip.durationFrames - Number(event.target.value)) })}/></label>
              <label>Затухание · {clip.fadeOutFrames ?? 0} кадров <input aria-label="Длительность затухания" type="range" min="0" max={Math.min(120, clip.durationFrames - (clip.fadeInFrames ?? 0))} step="1" value={clip.fadeOutFrames ?? 0} onChange={event => onUpdateAudioClip(clip.id, { fadeOutFrames: Number(event.target.value) })}/></label>
              <div className="voiceover-clip-actions"><button onClick={() => onSplitAudioClip(clip.id)} title="Разделить в позиции курсора">Разделить на курсоре</button><button onClick={() => onDuplicateAudioClip(clip.id)} title="Создать копию после клипа">Дублировать</button><button onClick={() => onRemoveAudioClip(clip.id)} title="Удалить только этот клип">Удалить клип</button></div>
            </div>)}
          </div>;
        })}
      </div>
      <small className="voiceover-disclaimer">Голосовая модель загружается отдельно от проекта и не встраивается в .rimanim. Аудиореплики встраиваются в проект (до 2 MiB на файл и 9 MiB суммарно по действующим ограничениям формата).</small>
    </div>
  </div>;
}
