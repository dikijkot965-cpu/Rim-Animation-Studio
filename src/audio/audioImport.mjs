const MAX_IMPORTED_WAV_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const SUPPORTED_TYPES = new Set(["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp3", "audio/ogg", "audio/webm"]);

function clampSample(value) {
  return Math.max(-1, Math.min(1, Number.isFinite(value) ? value : 0));
}

/** Encode a decoded browser AudioBuffer as bounded, stereo PCM16 WAV. */
export function encodeAudioBufferToWav(audioBuffer, maxBytes = MAX_IMPORTED_WAV_BYTES) {
  if (!audioBuffer || !Number.isInteger(audioBuffer.numberOfChannels) || audioBuffer.numberOfChannels < 1 ||
      !Number.isInteger(audioBuffer.length) || audioBuffer.length < 1 ||
      !Number.isInteger(audioBuffer.sampleRate) || audioBuffer.sampleRate < 8000 || audioBuffer.sampleRate > 96000) {
    throw new TypeError("Декодер вернул некорректный аудиобуфер");
  }
  const frames = audioBuffer.length;
  const bytesRequired = 44 + frames * 4;
  if (bytesRequired > maxBytes) {
    const seconds = (frames / audioBuffer.sampleRate).toFixed(1);
    throw new Error(`Импортированный файл слишком длинный для текущего лимита проекта (2 MiB WAV, ${seconds} с). Обрежьте исходник или импортируйте короткий фрагмент.`);
  }
  const left = audioBuffer.getChannelData(0);
  const right = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : left;
  const buffer = new ArrayBuffer(bytesRequired);
  const view = new DataView(buffer);
  const write = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  write(0, "RIFF"); view.setUint32(4, bytesRequired - 8, true); write(8, "WAVE");
  write(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 2, true); view.setUint32(24, audioBuffer.sampleRate, true);
  view.setUint32(28, audioBuffer.sampleRate * 4, true); view.setUint16(32, 4, true);
  view.setUint16(34, 16, true); write(36, "data"); view.setUint32(40, frames * 4, true);
  for (let i = 0; i < frames; i++) {
    const l = clampSample(left[i]); const r = clampSample(right[i]);
    view.setInt16(44 + i * 4, Math.round(l * (l < 0 ? 32768 : 32767)), true);
    view.setInt16(46 + i * 4, Math.round(r * (r < 0 ? 32768 : 32767)), true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/** Decode WAV/MP3/OGG/WebM through the browser codec stack, then normalize to project PCM WAV. */
export async function decodeAudioFileToWav(file) {
  if (!(file instanceof Blob) || file.size < 1) throw new Error("Выберите непустой аудиофайл");
  if (file.size > MAX_INPUT_BYTES) throw new Error("Исходный аудиофайл превышает лимит импорта 32 MiB");
  const type = String(file.type || "").toLowerCase();
  const extension = file.name?.split(".").pop()?.toLowerCase();
  if (type && !SUPPORTED_TYPES.has(type) && !["wav", "mp3", "ogg", "oga", "webm"].includes(extension)) {
    throw new Error("Поддерживаются WAV, MP3, OGG и WebM-аудио");
  }
  const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioContextClass) throw new Error("Браузер не предоставляет Web Audio API для импорта");
  const context = new AudioContextClass();
  try {
    const bytes = await file.arrayBuffer();
    let decoded;
    try {
      decoded = await context.decodeAudioData(bytes.slice(0));
    } catch {
      throw new Error("Браузер не смог декодировать этот аудиофайл. Проверьте формат и целостность файла.");
    }
    return encodeAudioBufferToWav(decoded);
  } finally {
    await context.close().catch(() => undefined);
  }
}
