import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parsePcm16WavBytes } from '../../src/audio/pcmWav.mjs';
import { synthesizePiperVoice, validatePiperRequest, MAX_PIPER_WAV_BYTES } from './piperTts.mjs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULTS = {
  maxWidth: 3840,
  maxHeight: 2160,
  maxFps: 60,
  maxFrames: 10800,
  maxFrameBytes: 12 * 1024 * 1024,
  maxAudioBytes: 64 * 1024 * 1024,
  maxJobBytes: 2 * 1024 * 1024 * 1024,
  maxOutputBytes: 2 * 1024 * 1024 * 1024,
  maxTotalBytes: 10 * 1024 * 1024 * 1024,
  retentionMs: 24 * 60 * 60 * 1000,
  maxActiveJobs: 2,
  renderTimeoutMs: 30 * 60 * 1000,
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function validateRenderJob(input, limits = DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  const { width, height, fps, frameCount } = input;
  const hasAudio = input.hasAudio ?? false;
  if (typeof hasAudio !== 'boolean') throw new HttpError(400, 'hasAudio must be a boolean');
  if (!Number.isInteger(width) || width < 16 || width > limits.maxWidth) {
    throw new HttpError(400, `width must be an integer from 16 to ${limits.maxWidth}`);
  }
  if (!Number.isInteger(height) || height < 16 || height > limits.maxHeight) {
    throw new HttpError(400, `height must be an integer from 16 to ${limits.maxHeight}`);
  }
  if (width * height > limits.maxWidth * limits.maxHeight) {
    throw new HttpError(400, 'Requested pixel count exceeds the render limit');
  }
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new HttpError(400, 'H.264 output requires even width and height');
  }
  if (!Number.isInteger(fps) || fps < 1 || fps > limits.maxFps) {
    throw new HttpError(400, `fps must be an integer from 1 to ${limits.maxFps}`);
  }
  if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > limits.maxFrames) {
    throw new HttpError(400, `frameCount must be an integer from 1 to ${limits.maxFrames}`);
  }
  return { width, height, fps, frameCount, hasAudio };
}

export function buildFfmpegArgs(job, inputPattern, outputPath) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-framerate', String(job.fps),
    '-start_number', '1',
    '-i', inputPattern,
  ];
  if (job.hasAudio) {
    args.push('-i', join(dirname(inputPattern), 'audio.wav'), '-map', '0:v:0', '-map', '1:a:0');
  } else {
    args.push('-an');
  }
  // For audio renders, let the frame-derived output duration cap both streams.
  // FFmpeg 5.1 can stop muxing AAC early when -frames:v terminates the output
  // before the padded audio filter has drained. The image sequence is already
  // finite and contains exactly frameCount frames, so -t is the safe joint cap.
  if (!job.hasAudio) args.push('-frames:v', String(job.frameCount));
  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
  );
  if (job.hasAudio) {
    const durationSeconds = job.frameCount / job.fps;
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new TypeError('Audio render duration must be positive');
    // Normalize audio PTS, add a bounded one-second tail before trimming to the
    // frame-derived scene duration, then cap the mux. `whole_dur` alone was not
    // reliable in the production FFmpeg 5.1 worker image (AAC ended at 4.086 s
    // for a verified five-second PCM input).
    const audioSampleCount = Math.round(durationSeconds * 44_100);
    if (!Number.isSafeInteger(audioSampleCount) || audioSampleCount < 1) throw new RangeError('Audio render sample count is outside the supported range');
    args.push('-af', 'apad=pad_dur=1,atrim=end_sample=' + audioSampleCount + ',asetpts=N/SR/TB', '-c:a', 'aac', '-b:a', '192k', '-t', String(durationSeconds));
  }
  args.push('-movflags', '+faststart', '-fs', String(job.maxOutputBytes ?? DEFAULTS.maxOutputBytes), outputPath);
  return args;
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function isAuthorized(req, token) {
  const supplied = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : '';
  if (!token || !supplied) return false;
  const expectedBytes = Buffer.from(token);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

async function readJson(req, maxBytes = 64 * 1024) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > maxBytes) throw new HttpError(413, 'JSON request is too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'JSON request is too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Malformed JSON request');
  }
}

async function readJob(directory) {
  try {
    return JSON.parse(await readFile(join(directory, 'job.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(404, 'Render job not found');
    throw error;
  }
}

async function saveJob(directory, job) {
  const temporary = join(directory, 'job.json.tmp');
  await writeFile(temporary, JSON.stringify(job, null, 2), { mode: 0o600 });
  await rename(temporary, join(directory, 'job.json'));
}

async function pruneExpiredJobs(rootDir, retentionMs) {
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
    const directory = join(rootDir, entry.name);
    try {
      const job = await readJob(directory);
      if (job.status === 'encoding') continue;
      const timestamp = Date.parse(job.completedAt ?? job.updatedAt ?? job.createdAt);
      if (Number.isFinite(timestamp) && now - timestamp > retentionMs) {
        await rm(directory, { recursive: true, force: true });
      }
    } catch { /* Leave unreadable job directories for manual inspection. */ }
  }
}

async function getStorageUsage(rootDir, limits) {
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  let storedBytes = 0;
  let reservedBytes = 0;
  let activeJobs = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
    try {
      const job = await readJob(join(rootDir, entry.name));
      const frameBytes = Number(job.totalBytes) || 0;
      const outputBytes = Number(job.outputBytes) || 0;
      storedBytes += frameBytes + outputBytes;
      if (job.status === 'uploading' || job.status === 'encoding') {
        activeJobs += 1;
        reservedBytes += Math.max(0, limits.maxJobBytes - frameBytes) + limits.maxOutputBytes;
      }
    } catch { /* Ignore incomplete metadata when calculating admission capacity. */ }
  }
  return { storedBytes, reservedBytes, activeJobs };
}

async function readPngHeader(path) {
  const handle = await open(path, 'r');
  try {
    // PNG IHDR is the first chunk and contains the dimensions before any
    // compressed image data is processed by FFmpeg.
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !header.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    if (header.readUInt32BE(8) !== 13 || header.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    if (width < 1 || height < 1) return null;
    return { width, height };
  } finally {
    await handle.close();
  }
}

async function validatePcmWav(path, maxBytes) {
  const info = await stat(path);
  if (info.size < 44 || info.size > maxBytes) throw new HttpError(413, 'WAV payload is outside the configured size range');
  const handle = await open(path, 'r');
  try {
    const header = Buffer.alloc(44);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== 44 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE' || header.toString('ascii', 12, 16) !== 'fmt ' || header.toString('ascii', 36, 40) !== 'data') throw new HttpError(415, 'Audio upload must be a canonical PCM WAV file');
    const format = header.readUInt16LE(20), channels = header.readUInt16LE(22), sampleRate = header.readUInt32LE(24), bits = header.readUInt16LE(34), dataBytes = header.readUInt32LE(40);
    if (format !== 1 || ![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || bits !== 16 || dataBytes % (channels * 2) !== 0 || dataBytes + 44 > info.size) throw new HttpError(415, 'Audio must be PCM WAV, 16-bit, mono or stereo, 8–96 kHz');
    return { bytes: info.size, sampleRate, channels, durationSeconds: dataBytes / (sampleRate * channels * 2) };
  } finally { await handle.close(); }
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function acquireLock(locks, id, task) {
  const previous = locks.get(id) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  locks.set(id, current);
  return current.finally(() => {
    if (locks.get(id) === current) locks.delete(id);
  });
}

export async function recoverRenderJobs(rootDir) {
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const entries = await readdir(rootDir, { withFileTypes: true });
  const recovered = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
    const directory = join(rootDir, entry.name);
    try {
      const job = await readJob(directory);
      const previousUploadedFrames = Number(job.uploadedFrames) || 0;
      let contiguous = 0;
      let totalBytes = 0;
      for (let frame = 1; frame <= job.frameCount; frame += 1) {
        const framePath = join(directory, `frame-${String(frame).padStart(6, '0')}.png`);
        const frameStat = await stat(framePath).catch(() => null);
        if (!frameStat) break;
        const dimensions = await readPngHeader(framePath);
        if (!dimensions || dimensions.width !== job.width || dimensions.height !== job.height) break;
        contiguous += 1;
        totalBytes += frameStat.size;
      }
      const audioStat = await stat(join(directory, 'audio.wav')).catch(() => null);
      const audioBytes = audioStat?.size ?? 0;
      if (audioBytes > 0) totalBytes += audioBytes;
      job.audioBytes = audioBytes;
      job.audioUploaded = audioBytes > 0;
      // Remove only temporary artifacts; accepted PNG frames are the durable source of truth.
      for (const file of await readdir(directory)) {
        if (file.endsWith('.tmp') || file === 'output.tmp.mp4' || file.startsWith('.frame-')) {
          await rm(join(directory, file), { force: true });
        }
      }
      const previousStatus = job.status;
      job.uploadedFrames = contiguous;
      job.totalBytes = totalBytes;
      if (previousStatus === 'encoding') {
        // A child process cannot survive a worker restart. Re-encode from durable PNGs.
        job.status = 'uploading';
        job.error = 'Encoding was interrupted by worker restart; all accepted frames were retained. Submit complete to retry.';
      } else if (previousStatus === 'uploading' && contiguous !== previousUploadedFrames) {
        job.error = 'Upload manifest reconciled from durable frame files after restart.';
      }
      if (previousStatus === 'complete' && !(await stat(join(directory, 'output.mp4')).catch(() => null))) {
        job.status = contiguous === job.frameCount ? 'uploading' : 'failed';
        job.error = 'Completed output was missing during recovery; source frames were retained.';
      }
      job.recoveredAt = new Date().toISOString();
      job.updatedAt = job.recoveredAt;
      await saveJob(directory, job);
      recovered.push({ id: job.id, previousStatus, status: job.status, uploadedFrames: contiguous });
    } catch {
      // Keep unreadable directories intact for operator inspection.
    }
  }
  return recovered;
}

export function createRenderWorkerServer(options = {}) {
  const token = options.token ?? process.env.RIM_RENDER_TOKEN;
  const rootDir = options.rootDir ?? process.env.RIM_RENDER_DIR ?? join(tmpdir(), 'rim-render-jobs');
  const ffmpegPath = options.ffmpegPath ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
  const synthesizeVoice = options.synthesizeVoice ?? synthesizePiperVoice;
  const limits = { ...DEFAULTS, ...options.limits };
  const originInput = options.allowedOrigins ?? process.env.RIM_RENDER_ALLOWED_ORIGINS ?? '';
  const allowedOrigins = new Set((Array.isArray(originInput) ? originInput : String(originInput).split(','))
    .map(origin => String(origin).trim()).filter(Boolean));
  const locks = new Map();
  const processes = new Map();
  const recovery = recoverRenderJobs(rootDir);

  async function encodeJob(id, directory, job) {
    const inputPattern = join(directory, 'frame-%06d.png');
    const temporaryOutput = join(directory, 'output.tmp.mp4');
    const outputPath = join(directory, 'output.mp4');
    const args = buildFfmpegArgs(job, inputPattern, temporaryOutput);
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    processes.set(id, child);
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    const timeout = setTimeout(() => child.kill('SIGKILL'), limits.renderTimeoutMs);
    const result = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ code: null, error: error.message }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    }).finally(() => clearTimeout(timeout));
    processes.delete(id);

    if (result.code === 0) {
      await rename(temporaryOutput, outputPath);
      job.status = 'complete';
      job.completedAt = new Date().toISOString();
      job.outputBytes = (await stat(outputPath)).size;
      if (job.outputBytes === 0 || job.outputBytes >= limits.maxOutputBytes) {
        await rm(outputPath, { force: true });
        job.outputBytes = 0;
        job.status = 'failed';
        job.error = 'MP4 output exceeded the configured size limit';
      } else {
        job.outputSha256 = await hashFile(outputPath);
      }
    } else {
      await rm(temporaryOutput, { force: true });
      job.status = 'failed';
      job.error = result.error ?? (result.signal ? `FFmpeg terminated by ${result.signal}` : (stderr.trim() || `FFmpeg exited with code ${result.code}`));
    }
    await saveJob(directory, job);
  }

  const server = createServer(async (req, res) => {
    try {
      await recovery;
      const origin = req.headers.origin;
      if (origin) {
        if (!allowedOrigins.has(origin)) throw new HttpError(403, 'Origin is not allowed by the render worker');
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('access-control-allow-headers', 'Authorization, Content-Type');
        res.setHeader('access-control-max-age', '600');
        res.setHeader('vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        if (!origin) throw new HttpError(400, 'CORS preflight requires an Origin header');
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return json(res, 200, { status: 'ok', service: 'rim-render-worker' });
      }
      if (!isAuthorized(req, token)) throw new HttpError(401, 'Unauthorized');
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'POST' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'tts') {
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new HttpError(415, 'TTS requests must use application/json');
        let request;
        try { request = validatePiperRequest(await readJson(req, 16 * 1024)); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Invalid TTS request'); }
        let result;
        try { result = await synthesizeVoice(request); }
        catch (error) { throw new HttpError(502, error instanceof Error ? error.message : 'Piper synthesis failed'); }
        const wav = Buffer.isBuffer(result) ? result : result?.wav;
        if (!(wav instanceof Uint8Array) || wav.byteLength < 44 || wav.byteLength > MAX_PIPER_WAV_BYTES) {
          throw new HttpError(502, 'Piper returned an invalid or oversized WAV artifact');
        }
        let metadata;
        try { metadata = parsePcm16WavBytes(wav); }
        catch { throw new HttpError(502, 'Piper returned a malformed PCM16 WAV artifact'); }
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': wav.byteLength,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-rim-tts-voice': request.voiceId,
          'x-rim-tts-duration-seconds': String(metadata.durationSeconds),
          'x-rim-tts-sample-rate': String(metadata.sampleRate),
        });
        return res.end(wav);
      }

      if (req.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'jobs') {
        const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
        const jobs = [];
        for (const entry of entries) {
          if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
          try {
            const item = await readJob(join(rootDir, entry.name));
            jobs.push({ id: item.id, status: item.status, width: item.width, height: item.height, fps: item.fps,
              frameCount: item.frameCount, uploadedFrames: item.uploadedFrames, createdAt: item.createdAt,
              updatedAt: item.updatedAt, outputBytes: item.outputBytes ?? 0, outputSha256: item.outputSha256 ?? null,
              checksumAlgorithm: item.outputSha256 ? 'sha256' : null,
              audioIncluded: item.status === 'complete' && item.hasAudio === true && item.audioUploaded === true,
              downloadUrl: item.status === 'complete' ? `/v1/jobs/${item.id}/output` : null, error: item.error });
          } catch { /* Skip corrupt metadata without hiding other jobs. */ }
        }
        jobs.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
        return json(res, 200, { jobs });
      }

      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'retry') {
        const id = parts[2];
        if (!JOB_ID_PATTERN.test(id)) throw new HttpError(404, 'Render job not found');
        const directory = join(rootDir, id);
        return await acquireLock(locks, id, async () => {
          const currentJob = await readJob(directory);
          if (!['failed', 'uploading'].includes(currentJob.status)) throw new HttpError(409, 'Job cannot be retried in its current state');
          if (currentJob.uploadedFrames !== currentJob.frameCount) throw new HttpError(409, 'Not all source frames are available');
          if (currentJob.hasAudio && !currentJob.audioUploaded) throw new HttpError(409, 'The audio mix must be uploaded before encoding');
          currentJob.status = 'encoding';
          currentJob.error = undefined;
          currentJob.updatedAt = new Date().toISOString();
          await saveJob(directory, currentJob);
          void encodeJob(id, directory, currentJob).catch(async (error) => {
            currentJob.status = 'failed';
            currentJob.error = error instanceof Error ? error.message : 'Unknown render error';
            await saveJob(directory, currentJob).catch(() => {});
          });
          return json(res, 202, { id, status: 'encoding', retry: true });
        });
      }

      if (req.method === 'POST' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'jobs') {
        const config = validateRenderJob(await readJson(req), limits);
        await mkdir(rootDir, { recursive: true, mode: 0o700 });
        return await acquireLock(locks, '__capacity__', async () => {
          await pruneExpiredJobs(rootDir, limits.retentionMs);
          const usage = await getStorageUsage(rootDir, limits);
          if (usage.activeJobs >= limits.maxActiveJobs) throw new HttpError(429, 'Render queue is full; retry later');
          const requiredReservation = limits.maxJobBytes + limits.maxOutputBytes;
          if (usage.storedBytes + usage.reservedBytes + requiredReservation > limits.maxTotalBytes) {
            throw new HttpError(507, 'Render worker storage capacity is exhausted');
          }
          const id = randomUUID();
          const directory = join(rootDir, id);
          await mkdir(directory, { mode: 0o700 });
          const job = {
            id, ...config, maxOutputBytes: limits.maxOutputBytes, status: 'uploading', uploadedFrames: 0, totalBytes: 0, audioBytes: 0, audioUploaded: false,
            createdAt: new Date().toISOString(),
          };
          await saveJob(directory, job);
          return json(res, 201, { id, status: job.status, frameUploadTemplate: `/v1/jobs/${id}/frames/{frameNumber}` });
        });
      }

      if (parts.length < 3 || parts[0] !== 'v1' || parts[1] !== 'jobs' || !JOB_ID_PATTERN.test(parts[2])) {
        throw new HttpError(404, 'Route not found');
      }
      const id = parts[2];
      const directory = join(rootDir, id);
      const job = await readJob(directory);

      if (req.method === 'GET' && parts.length === 3) {
        return json(res, 200, {
          id: job.id, status: job.status, width: job.width, height: job.height, fps: job.fps,
          frameCount: job.frameCount, uploadedFrames: job.uploadedFrames,
          createdAt: job.createdAt, completedAt: job.completedAt,
          outputBytes: job.outputBytes, outputSha256: job.outputSha256,
          checksumAlgorithm: job.outputSha256 ? 'sha256' : null,
          audioIncluded: job.status === 'complete' && job.hasAudio === true && job.audioUploaded === true,
          downloadUrl: job.status === 'complete' ? `/v1/jobs/${id}/output` : null,
          error: job.error,
        });
      }

      if (req.method === 'PUT' && parts.length === 5 && parts[3] === 'frames') {
        return await acquireLock(locks, id, async () => {
          const currentJob = await readJob(directory);
          if (currentJob.status !== 'uploading') throw new HttpError(409, 'Job is not accepting frames');
          const frameNumber = Number(parts[4]);
          if (!Number.isInteger(frameNumber) || frameNumber < 1 || frameNumber > currentJob.frameCount) {
            throw new HttpError(400, 'Frame number is outside the job range');
          }
          if (req.headers['content-type']?.split(';')[0] !== 'image/png') {
            throw new HttpError(415, 'Frames must be uploaded as image/png');
          }
          if (Number(req.headers['content-length'] || 0) > limits.maxFrameBytes) {
            throw new HttpError(413, 'Frame exceeds the per-frame upload limit');
          }
          const frameName = `frame-${String(frameNumber).padStart(6, '0')}.png`;
          const finalPath = join(directory, frameName);
          const temporaryPath = join(directory, `.${frameName}.${randomUUID()}.tmp`);
          const hash = createHash('sha256');
          let bytes = 0;
          const limiter = new Transform({
            transform(chunk, encoding, callback) {
              bytes += chunk.length;
              if (bytes > limits.maxFrameBytes) return callback(new HttpError(413, 'Frame exceeds the per-frame upload limit'));
              hash.update(chunk);
              callback(null, chunk);
            },
          });
          try {
            await pipeline(req, limiter, createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }));
            const pngHeader = bytes >= 24 ? await readPngHeader(temporaryPath) : null;
            if (!pngHeader) throw new HttpError(400, 'Uploaded frame has an invalid PNG header');
            if (pngHeader.width !== currentJob.width || pngHeader.height !== currentJob.height) {
              throw new HttpError(400, `PNG dimensions must match the render job (${currentJob.width}×${currentJob.height})`);
            }
            const digest = hash.digest('hex');
            if (frameNumber <= currentJob.uploadedFrames) {
              const existing = await stat(finalPath).catch(() => null);
              if (!existing || existing.size !== bytes || (await hashFile(finalPath)) !== digest) {
                throw new HttpError(409, 'A different frame already occupies this sequence number');
              }
              await rm(temporaryPath, { force: true });
              return json(res, 200, { frame: frameNumber, uploadedFrames: currentJob.uploadedFrames, idempotent: true });
            }
            if (frameNumber !== currentJob.uploadedFrames + 1) throw new HttpError(409, `Expected frame ${currentJob.uploadedFrames + 1}`);
            if (currentJob.totalBytes + bytes > limits.maxJobBytes) throw new HttpError(413, 'Render job upload quota exceeded');
            await rename(temporaryPath, finalPath);
            currentJob.uploadedFrames += 1;
            currentJob.totalBytes += bytes;
            currentJob.updatedAt = new Date().toISOString();
            await saveJob(directory, currentJob);
            return json(res, 201, { frame: frameNumber, uploadedFrames: currentJob.uploadedFrames, totalBytes: currentJob.totalBytes, sha256: digest });
          } catch (error) {
            await rm(temporaryPath, { force: true });
            throw error;
          }
        });
      }

      if (req.method === 'PUT' && parts.length === 4 && parts[3] === 'audio') {
        return await acquireLock(locks, id, async () => {
          const currentJob = await readJob(directory);
          if (currentJob.status !== 'uploading') throw new HttpError(409, 'Job is not accepting audio');
          if (!currentJob.hasAudio) throw new HttpError(409, 'This render job was created without an audio stream');
          if (req.headers['content-type']?.split(';')[0] !== 'audio/wav') throw new HttpError(415, 'Audio must be uploaded as audio/wav');
          if (Number(req.headers['content-length'] || 0) > limits.maxAudioBytes) throw new HttpError(413, 'Audio mix exceeds the per-job audio upload limit');
          const temporaryPath = join(directory, `.audio-${randomUUID()}.tmp`);
          const finalPath = join(directory, 'audio.wav');
          const hash = createHash('sha256');
          let bytes = 0;
          const limiter = new Transform({
            transform(chunk, encoding, callback) {
              bytes += chunk.length;
              if (bytes > limits.maxAudioBytes) return callback(new HttpError(413, 'Audio mix exceeds the per-job audio upload limit'));
              hash.update(chunk);
              callback(null, chunk);
            },
          });
          try {
            await pipeline(req, limiter, createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }));
            const wav = await validatePcmWav(temporaryPath, limits.maxAudioBytes);
            const digest = hash.digest('hex');
            if (currentJob.audioUploaded) {
              const existing = await stat(finalPath).catch(() => null);
              if (!existing || existing.size !== bytes || currentJob.audioSha256 !== digest) throw new HttpError(409, 'A different audio mix is already attached to this render job');
              await rm(temporaryPath, { force: true });
              return json(res, 200, { id, audioUploaded: true, idempotent: true, audioBytes: bytes });
            }
            if (currentJob.totalBytes + bytes > limits.maxJobBytes) throw new HttpError(413, 'Render job upload quota exceeded by audio mix');
            await rename(temporaryPath, finalPath);
            currentJob.audioUploaded = true;
            currentJob.audioBytes = bytes;
            currentJob.audioSha256 = digest;
            currentJob.audioDurationSeconds = wav.durationSeconds;
            currentJob.totalBytes += bytes;
            currentJob.updatedAt = new Date().toISOString();
            await saveJob(directory, currentJob);
            return json(res, 201, { id, audioUploaded: true, audioBytes: bytes, durationSeconds: wav.durationSeconds, sha256: digest });
          } catch (error) {
            await rm(temporaryPath, { force: true });
            throw error;
          }
        });
      }

      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'complete') {
        return await acquireLock(locks, id, async () => {
          const currentJob = await readJob(directory);
          if (currentJob.status !== 'uploading') throw new HttpError(409, 'Job is not in the uploading state');
          if (currentJob.uploadedFrames !== currentJob.frameCount) throw new HttpError(409, `Uploaded ${currentJob.uploadedFrames} of ${currentJob.frameCount} frames`);
          if (currentJob.hasAudio && !currentJob.audioUploaded) throw new HttpError(409, 'The audio mix must be uploaded before encoding');
          currentJob.status = 'encoding';
          currentJob.updatedAt = new Date().toISOString();
          await saveJob(directory, currentJob);
          void encodeJob(id, directory, currentJob).catch(async (error) => {
            currentJob.status = 'failed';
            currentJob.error = error instanceof Error ? error.message : 'Unknown render error';
            await saveJob(directory, currentJob).catch(() => {});
          });
          return json(res, 202, { id, status: 'encoding' });
        });
      }

      if (req.method === 'GET' && parts.length === 4 && parts[3] === 'output') {
        if (job.status !== 'complete') throw new HttpError(409, 'Render output is not ready');
        const outputPath = join(directory, 'output.mp4');
        const outputStat = await stat(outputPath);
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': outputStat.size,
          'content-disposition': `attachment; filename="rim-render-${basename(id)}.mp4"`,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'x-rim-output-sha256': job.outputSha256 ?? '',
          'x-rim-audio-included': job.hasAudio === true && job.audioUploaded === true ? 'true' : 'false',
        });
        const outputStream = createReadStream(outputPath);
        outputStream.on('error', () => res.destroy());
        return outputStream.pipe(res);
      }

      if (req.method === 'DELETE' && parts.length === 3) {
        // Serialize deletion with uploads and completion, then re-read state.
        // Otherwise a stale pre-lock snapshot can delete a job while another
        // request is writing its next frame or transitioning it to encoding.
        return await acquireLock(locks, id, async () => {
          const currentJob = await readJob(directory);
          if (currentJob.status === 'encoding') {
            processes.get(id)?.kill('SIGTERM');
            throw new HttpError(409, 'Encoding job is stopping; retry deletion after status changes');
          }
          await rm(directory, { recursive: true, force: true });
          return json(res, 200, { id, deleted: true });
        });
      }

      throw new HttpError(404, 'Route not found');
    } catch (error) {
      if (res.headersSent) return res.destroy();
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) process.stderr.write(`render-worker error: ${error instanceof Error ? error.message : String(error)}\n`);
      return json(res, status, { error: status === 500 ? 'Internal server error' : error.message });
    }
  });

  server.requestTimeout = 120_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const token = process.env.RIM_RENDER_TOKEN;
  if (!token || token.length < 32) {
    process.stderr.write('RIM_RENDER_TOKEN must be configured with at least 32 characters\n');
    process.exit(1);
  }
  const port = Number(process.env.PORT || 8788);
  const server = createRenderWorkerServer({ token });
  server.listen(port, '0.0.0.0', () => {
    process.stdout.write(`RIM render worker listening on :${port}\n`);
  });
}
