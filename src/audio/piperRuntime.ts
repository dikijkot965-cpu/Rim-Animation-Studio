import { createVisemeKeyframes } from "./visemeTimeline.mjs";

type PiperTensor = { data: Float32Array };
type PiperSession = {
  run(feeds: Record<string, unknown>): Promise<{ output: PiperTensor }>;
  release(): void;
};
type PiperOrt = {
  env: { wasm: { wasmPaths: Record<string, string>; numThreads: number } };
  InferenceSession: { create(model: ArrayBuffer, options: { executionProviders: string[] }): Promise<PiperSession> };
  Tensor: new (type: string, data: BigInt64Array | Float32Array, dims: number[]) => unknown;
};
type PiperPhonemizer = {
  callMain(args: string[]): number;
};
type PiperFactory = (options: Record<string, unknown>) => Promise<PiperPhonemizer>;
type PiperConfig = {
  audio?: { sample_rate?: number };
  espeak?: { voice?: string };
  inference?: { noise_scale?: number; length_scale?: number; noise_w?: number };
  phoneme_id_map: Record<string, number[]>;
};
declare global {
  interface Window {
    ort?: PiperOrt;
    createPiperPhonemize?: PiperFactory;
  }
}

const CACHE_DB = "rim-studio-offline-tts";
const CACHE_STORE = "runtime-assets";
const MAX_RUNTIME_ASSET_BYTES = 128 * 1024 * 1024;

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? (bytes / (1024 * 1024)).toFixed(1) + " MiB"
    : (bytes / 1024).toFixed(0) + " KiB";
}
export const RUSSIAN_VOICE_PROFILES = [
  { id: "ru_RU-ruslan-medium", label: "Руслан", modelPath: "ru/ru_RU/ruslan/medium/ru_RU-ruslan-medium.onnx" },
  { id: "ru_RU-irina-medium", label: "Ирина", modelPath: "ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx" },
  { id: "ru_RU-dmitri-medium", label: "Дмитрий", modelPath: "ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx" },
  { id: "ru_RU-denis-medium", label: "Денис", modelPath: "ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx" },
] as const;
export type RussianVoiceId = typeof RUSSIAN_VOICE_PROFILES[number]["id"];
const VOICE_BASE_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main/";
const ASSETS = {
  ortScript: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist/ort.min.js",
  ortWasm: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist/ort-wasm.wasm",
  ortWasmSimd: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist/ort-wasm-simd.wasm",
  phonemizerScript: "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.js",
  phonemizerWasm: "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.wasm",
  phonemizerData: "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data",
} as const;

let databasePromise: Promise<IDBDatabase> | undefined;
type PiperRuntime = { ort: PiperOrt; phonemizer: PiperPhonemizer; urls: Record<string, string>; getOutput: () => Array<Record<string, unknown>>; resetOutput: () => void };
let runtimePromise: Promise<PiperRuntime> | undefined;
type CachedVoiceSession = { session: PiperSession; config: PiperConfig };
let voiceSessionPromise: Promise<CachedVoiceSession> | undefined;
let activeVoiceId: RussianVoiceId | undefined;
let synthesisQueue: Promise<void> = Promise.resolve();

function enqueueRuntimeOperation<T>(operation: () => Promise<T>): Promise<T> {
  const task = synthesisQueue.then(operation);
  synthesisQueue = task.then(() => undefined, () => undefined);
  return task;
}
const MAX_VOICEOVER_BYTES = 2 * 1024 * 1024;
const MAX_VOICEOVER_SAMPLES = Math.floor((MAX_VOICEOVER_BYTES - 44) / 2);

type SpeechSegment = { text: string; pauseMs: number };

/** Split long narration at natural punctuation boundaries while keeping model inputs bounded. */
function splitSpeechText(input: string, maxSegmentLength = 220): SpeechSegment[] {
  const words = input.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const segments: SpeechSegment[] = [];
  let current = "";
  const flush = (pauseMs: number) => {
    if (!current) return;
    segments.push({ text: current, pauseMs });
    current = "";
  };
  for (const word of words) {
    if (Array.from(word).length > maxSegmentLength) {
      flush(120);
      const characters = Array.from(word);
      for (let offset = 0; offset < characters.length; offset += maxSegmentLength) {
        const part = characters.slice(offset, offset + maxSegmentLength).join("");
        if (offset + maxSegmentLength < characters.length) segments.push({ text: part, pauseMs: 120 });
        else current = part;
      }
      continue;
    }
    if (current && current.length + word.length + 1 > maxSegmentLength) flush(120);
    current = current ? current + " " + word : word;
    if (/[.!?…][»"'’)]*$/.test(word)) flush(420);
    else if (/[;:][»"'’)]*$/.test(word)) flush(240);
    else if (/[,][»"'’)]*$/.test(word)) flush(150);
  }
  flush(0);
  if (segments.length) segments[segments.length - 1].pauseMs = 0;
  return segments;
}

function openCache(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(CACHE_DB, 1);
    let settled = false;
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(CACHE_STORE)) request.result.createObjectStore(CACHE_STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      db.onversionchange = () => {
        db.close();
        databasePromise = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(request.error ?? new Error("Не удалось открыть локальный кеш озвучки"));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error("Локальный кеш озвучки заблокирован другой вкладкой. Закройте старую вкладку RIM Studio и повторите попытку."));
    };
  });
  databasePromise = pending.catch(error => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

async function cachedAsset(
  key: string,
  url: string,
  progress?: (message: string) => void,
  minimumBytes = 1,
): Promise<Blob> {
  const db = await openCache();
  const cached = await new Promise<Blob | undefined>((resolve, reject) => {
    const request = db.transaction(CACHE_STORE, "readonly").objectStore(CACHE_STORE).get(key);
    request.onsuccess = () => resolve(request.result as Blob | undefined);
    request.onerror = () => reject(request.error);
  });
  if (cached instanceof Blob && cached.size >= minimumBytes && cached.size <= MAX_RUNTIME_ASSET_BYTES) return cached;
  if (cached instanceof Blob) {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(CACHE_STORE, "readwrite");
      transaction.objectStore(CACHE_STORE).delete(key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  }

  progress?.("Загрузка компонента: " + key);
  const response = await fetch(url, { mode: "cors", credentials: "omit" });
  if (!response.ok) throw new Error("Не удалось загрузить " + key + ": HTTP " + response.status);
  const declaredBytes = Number(response.headers.get("content-length")) || 0;
  if (declaredBytes > MAX_RUNTIME_ASSET_BYTES) throw new Error("Файл " + key + " превышает безопасный лимит загрузки 128 MiB");

  let blob: Blob;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > MAX_RUNTIME_ASSET_BYTES) {
          await reader.cancel();
          throw new Error("Файл " + key + " превысил безопасный лимит загрузки 128 MiB");
        }
        chunks.push(value);
        const total = declaredBytes || 0;
        const suffix = total > 0 ? " / " + formatBytes(total) + " · " + Math.min(100, Math.round(received / total * 100)) + "%" : "";
        progress?.("Загрузка " + key + " · " + formatBytes(received) + suffix);
      }
    } finally {
      reader.releaseLock();
    }
    blob = new Blob(chunks as unknown as BlobPart[], { type: response.headers.get("content-type") ?? "application/octet-stream" });
  } else {
    blob = await response.blob();
    progress?.("Загружено " + key + " · " + formatBytes(blob.size));
  }
  if (blob.size < minimumBytes) throw new Error("Файл " + key + " неполный или повреждён: " + formatBytes(blob.size));
  if (blob.size > MAX_RUNTIME_ASSET_BYTES) throw new Error("Файл " + key + " превышает безопасный лимит загрузки 128 MiB");
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(CACHE_STORE, "readwrite");
    transaction.objectStore(CACHE_STORE).put(blob, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("Не удалось сохранить " + key));
  });
  return blob;
}

async function scriptFromBlob(blob: Blob): Promise<void> {
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.async = true;
      script.src = url;
      script.onload = () => { script.remove(); resolve(); };
      script.onerror = () => { script.remove(); reject(new Error("Не удалось инициализировать локальный TTS runtime")); };
      document.head.appendChild(script);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function loadVoiceSession(runtime: PiperRuntime, voiceId: RussianVoiceId, progress?: (message: string) => void): Promise<CachedVoiceSession> {
  const profile = RUSSIAN_VOICE_PROFILES.find(item => item.id === voiceId);
  if (!profile) throw new Error("Выбран неизвестный профиль русского голоса");
  if (voiceSessionPromise && activeVoiceId === voiceId) return voiceSessionPromise;
  if (voiceSessionPromise) {
    const previous = await voiceSessionPromise.catch(() => undefined);
    previous?.session.release();
    voiceSessionPromise = undefined;
  }
  activeVoiceId = voiceId;
  const modelUrl = VOICE_BASE_URL + profile.modelPath + "?download=true";
  const configUrl = VOICE_BASE_URL + profile.modelPath + ".json?download=true";
  const modelKey = voiceId + ".onnx";
  const configKey = voiceId + ".onnx.json";
  const pending = (async () => {
    const modelBlob = await cachedAsset(modelKey, modelUrl, progress, 72 * 1024 * 1024);
    const configBlob = await cachedAsset(configKey, configUrl, progress, 32 * 1024);
    const config = JSON.parse(await configBlob.text()) as PiperConfig;
    if (!config.phoneme_id_map || !config.espeak?.voice) throw new Error("Конфигурация голосовой модели повреждена");
    const sampleRate = config.audio?.sample_rate ?? 22050;
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
      throw new Error("Голосовая модель объявила неподдерживаемую частоту дискретизации");
    }
    progress?.("Загрузка голоса " + profile.label + " в память…");
    const session = await runtime.ort.InferenceSession.create(await modelBlob.arrayBuffer(), { executionProviders: ["wasm"] });
    return { session, config };
  })();
  voiceSessionPromise = pending.catch(error => {
    voiceSessionPromise = undefined;
    activeVoiceId = undefined;
    throw error;
  });
  return voiceSessionPromise;
}

async function initializeRuntime(progress?: (message: string) => void): Promise<PiperRuntime> {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const keys = Object.keys(ASSETS) as Array<keyof typeof ASSETS>;
    const urls: Record<string, string> = {};
    try {
      const blobs = await Promise.all(keys.map(key => cachedAsset(key, ASSETS[key], progress)));
      keys.forEach((key, index) => { urls[key] = URL.createObjectURL(blobs[index]); });
      if (!window.ort) await scriptFromBlob(blobs[keys.indexOf("ortScript")]);
      if (!window.createPiperPhonemize) await scriptFromBlob(blobs[keys.indexOf("phonemizerScript")]);
      const ort = window.ort;
      const phonemizerFactory = window.createPiperPhonemize;
      if (!ort || !phonemizerFactory) throw new Error("TTS runtime не экспортировал необходимые API");
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmPaths = {
        "ort-wasm.wasm": urls.ortWasm,
        "ort-wasm-simd.wasm": urls.ortWasmSimd,
      };
      let output: Array<Record<string, unknown>> = [];
      const phonemizer = await phonemizerFactory({
        print: (line: string) => { try { output.push(JSON.parse(line)); } catch { /* ignore non-JSON runtime output */ } },
        printErr: (line: string) => console.warn("[RIM TTS phonemizer]", line),
        locateFile: (file: string) => file.endsWith(".data") ? urls.phonemizerData : urls.phonemizerWasm,
      });
      return {
        ort,
        phonemizer,
        urls,
        getOutput: () => output,
        resetOutput: () => { output = []; },
      };
    } catch (error) {
      Object.values(urls).forEach(URL.revokeObjectURL);
      runtimePromise = undefined;
      throw error;
    }
  })();
  return runtimePromise;
}

function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const write = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export type VoiceoverResult = { wav: Blob; durationSeconds: number; sampleRate: number; voiceId: RussianVoiceId; visemeKeyframes: { frame: number; viseme: "rest" | "closed" | "open" | "wide" | "round" | "teeth" | "fv" | "tongue" }[]; visemeAlignment: "estimated" };

async function synthesizeRussianVoiceoverInternal(
  text: string,
  options: { lengthScale?: number; voiceId?: RussianVoiceId; fps?: number; onProgress?: (message: string) => void } = {},
): Promise<VoiceoverResult> {
  const normalized = text.trim();
  if (!normalized) throw new Error("Введите текст для озвучивания");
  if (normalized.length > 1200) throw new Error("Одна реплика ограничена 1 200 символами. Длинный текст разделяйте на отдельные реплики.");
  const progress = options.onProgress;
  progress?.("Подготовка локального движка Piper…");
  const runtime = await initializeRuntime(progress);
  const voiceId = options.voiceId ?? RUSSIAN_VOICE_PROFILES[0].id;
   const { session, config } = await loadVoiceSession(runtime, voiceId, progress);
  const espeakVoice = config.espeak?.voice;
  if (!espeakVoice) throw new Error('Конфигурация голосовой модели не содержит язык eSpeak.');
  progress?.("Подготовка фраз и пауз…");
    const sampleRate = config.audio?.sample_rate ?? 22050;
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
      throw new Error("Голосовая модель объявила неподдерживаемую частоту дискретизации");
    }
    const inference = config.inference ?? {};
    const requestedLengthScale = options.lengthScale ?? 1;
    if (!Number.isFinite(requestedLengthScale)) throw new Error("Темп речи должен быть конечным числом");
    const lengthScale = Math.max(0.65, Math.min(1.5, requestedLengthScale));
    const chunks: Float32Array[] = [];
    const visemeKeyframes: { frame: number; viseme: "rest" | "closed" | "open" | "wide" | "round" | "teeth" | "fv" | "tongue" }[] = [];
    let elapsedSeconds = 0;
    let totalSamples = 0;
    const segments = splitSpeechText(normalized);
    progress?.("Синтез речи на устройстве…");
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      progress?.("Синтез фразы " + (index + 1) + " из " + segments.length + "…");
      runtime.resetOutput();
      const exitCode = runtime.phonemizer.callMain([
        "--espeak_data", "/espeak-ng-data",
        "--language", espeakVoice,
        "--input", JSON.stringify([{ text: segment.text }]),
      ]);
      const segmentOutput = runtime.getOutput();
      if (exitCode !== 0 || !segmentOutput.length) throw new Error("Фонемизатор не смог обработать фразу " + (index + 1));
      const phonemeIds = segmentOutput[0].phoneme_ids as number[] | undefined;
      if (!Array.isArray(phonemeIds) || !phonemeIds.length) throw new Error("Фонемизатор вернул пустую последовательность для фразы " + (index + 1));
      const input = BigInt64Array.from(phonemeIds.map(value => BigInt(value)));
      const feeds: Record<string, unknown> = {
        input: new runtime.ort.Tensor("int64", input, [1, input.length]),
        input_lengths: new runtime.ort.Tensor("int64", BigInt64Array.from([BigInt(input.length)]), [1]),
        scales: new runtime.ort.Tensor("float32", Float32Array.from([
          inference.noise_scale ?? 0.667, lengthScale, inference.noise_w ?? 0.8,
        ]), [3]),
      };
      let result: { output: PiperTensor };
      try {
        result = await session.run(feeds);
      } catch (error) {
        // A failed inference may leave a WASM session unusable. Drop it so the
        // next queued request can initialize a clean session.
        voiceSessionPromise = undefined;
        session.release();
        throw error;
      }
      const audio = result.output.data;
      const pauseSamples = Math.round(sampleRate * segment.pauseMs / 1000);
      if (!(audio instanceof Float32Array) || audio.length === 0) {
        throw new Error("Модель вернула пустой или неподдерживаемый аудиобуфер для фразы " + (index + 1));
      }
      if (totalSamples + audio.length + pauseSamples > MAX_VOICEOVER_SAMPLES) {
        throw new Error("Реплика превысит лимит 2 MiB. Разделите текст на более короткие реплики.");
      }
      chunks.push(audio);
      totalSamples += audio.length;
      visemeKeyframes.push(...createVisemeKeyframes({
        phonemeIds,
        phonemeIdMap: config.phoneme_id_map,
        startSeconds: elapsedSeconds,
        durationSeconds: audio.length / sampleRate,
        fps: options.fps ?? 24,
      }));
      elapsedSeconds += audio.length / sampleRate;
      if (pauseSamples > 0) {
        chunks.push(new Float32Array(pauseSamples));
        totalSamples += pauseSamples;
        elapsedSeconds += pauseSamples / sampleRate;
      }
    }
    const total = totalSamples;
    if (!total) throw new Error("Модель не создала аудиоданные");
    const pcm = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) { pcm.set(chunk, offset); offset += chunk.length; }
    const wav = encodeWav(pcm, sampleRate);
    if (wav.size > MAX_VOICEOVER_BYTES) throw new Error("Реплика получилась больше лимита встроенного аудиоассета 2 MiB. Разделите текст на более короткие реплики.");
    progress?.("Озвучка готова");
    const uniqueVisemes = [...new Map(visemeKeyframes.sort((a, b) => a.frame - b.frame).map(key => [key.frame, key])).values()];
    return { wav, durationSeconds: pcm.length / sampleRate, sampleRate, voiceId, visemeKeyframes: uniqueVisemes, visemeAlignment: "estimated" };
}

export function synthesizeRussianVoiceover(
  text: string,
  options: { lengthScale?: number; voiceId?: RussianVoiceId; fps?: number; onProgress?: (message: string) => void } = {},
): Promise<VoiceoverResult> {
  // The phonemizer instance has mutable stdout state. Serialize all access to it.
  return enqueueRuntimeOperation(() => synthesizeRussianVoiceoverInternal(text, options));
}

async function clearOfflineTtsCacheInternal(): Promise<void> {
  const voice = await voiceSessionPromise?.catch(() => undefined);
  voice?.session.release();
  voiceSessionPromise = undefined;
  activeVoiceId = undefined;
  const runtime = await runtimePromise?.catch(() => undefined);
  if (runtime) Object.values(runtime.urls).forEach(URL.revokeObjectURL);
  runtimePromise = undefined;
  const db = await openCache();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(CACHE_STORE, "readwrite");
      transaction.objectStore(CACHE_STORE).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error("Не удалось очистить кеш озвучки"));
    });
  } finally {
    db.close();
    databasePromise = undefined;
  }
}

export function clearOfflineTtsCache(): Promise<void> {
  // Cache invalidation shares the same queue, so it cannot revoke runtime URLs
  // while a synthesis is using them and later synthesis waits for the clear.
  return enqueueRuntimeOperation(clearOfflineTtsCacheInternal);
}
