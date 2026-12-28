import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parsePcm16WavBytes } from '../../src/audio/pcmWav.mjs';

export const PIPER_VOICES = Object.freeze([
  'ru_RU-ruslan-medium',
  'ru_RU-irina-medium',
  'ru_RU-dmitri-medium',
  'ru_RU-denis-medium',
]);
const VOICE_SET = new Set(PIPER_VOICES);
export const MAX_PIPER_TEXT_CHARS = 1200;
export const MAX_PIPER_WAV_BYTES = 2 * 1024 * 1024;

export function validatePiperRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('TTS request must be a JSON object');
  if (typeof input.text !== 'string') throw new TypeError('TTS text must be a string');
  const text = input.text.trim();
  if (!text || [...text].length > MAX_PIPER_TEXT_CHARS) throw new RangeError('TTS text must contain 1–1200 characters');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw new TypeError('TTS text contains unsupported control characters');
  const voiceId = input.voiceId ?? PIPER_VOICES[0];
  if (typeof voiceId !== 'string' || !VOICE_SET.has(voiceId)) throw new TypeError('Unsupported Russian Piper voice profile');
  return { text, voiceId };
}

function createPiperRunner({ executable, cacheDir, timeoutMs, spawnProcess }) {
  return async ({ text, voiceId }) => {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const tempDir = await mkdtemp(join(tmpdir(), 'rim-piper-'));
    const outputPath = join(tempDir, 'voiceover.wav');
    try {
      await new Promise((resolvePromise, rejectPromise) => {
        const child = spawnProcess(executable, [
          '--model', voiceId,
          '--data-dir', cacheDir,
          '--download-dir', cacheDir,
          '--output_file', outputPath,
        ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
        let stderr = '';
        let settled = false;
        let timedOut = false;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) rejectPromise(error);
          else resolvePromise();
        };
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on?.('data', chunk => { stderr = (stderr + chunk).slice(-6000); });
        child.once('error', error => finish(new Error('Piper process could not start: ' + error.message)));
        child.once('close', (code, signal) => {
          if (timedOut) finish(new Error('Piper synthesis exceeded its time limit'));
          else if (code === 0) finish();
          else finish(new Error('Piper synthesis failed' + (signal ? ' (' + signal + ')' : ' (exit ' + code + ')') + (stderr.trim() ? ': ' + stderr.trim() : '')));
        });
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeoutMs);
        child.stdin.on('error', error => finish(new Error('Could not send text to Piper: ' + error.message)));
        child.stdin.end(text, 'utf8');
      });
      const info = await stat(outputPath);
      if (!info.isFile() || info.size < 44 || info.size > MAX_PIPER_WAV_BYTES) {
        throw new Error('Piper WAV must be between 44 bytes and 2 MiB to fit a RIM project audio asset');
      }
      const wav = await readFile(outputPath);
      const parsed = parsePcm16WavBytes(wav);
      return { wav, durationSeconds: parsed.durationSeconds, sampleRate: parsed.sampleRate, channels: parsed.channels, voiceId };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  };
}

export function createPiperSynthesizer(options = {}) {
  const executable = options.executable ?? process.env.PIPER_BIN ?? 'piper';
  const cacheDir = resolve(options.cacheDir ?? process.env.RIM_TTS_DIR ?? '/var/lib/rim-render/tts');
  const timeoutMs = options.timeoutMs ?? 300_000;
  const spawnProcess = options.spawnProcess ?? spawn;
  const run = createPiperRunner({ executable, cacheDir, timeoutMs, spawnProcess });
  let queue = Promise.resolve();
  let pending = 0;
  return (input) => {
    const request = validatePiperRequest(input);
    if (pending >= (options.maxPending ?? 3)) throw new Error('Piper synthesis queue is full; retry shortly');
    pending += 1;
    const task = queue.then(() => run(request));
    queue = task.then(() => undefined, () => undefined);
    return task.finally(() => { pending -= 1; });
  };
}

export const synthesizePiperVoice = createPiperSynthesizer();
