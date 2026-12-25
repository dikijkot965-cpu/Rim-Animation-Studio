import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = basename(scriptDirectory) === 'scripts' ? resolve(scriptDirectory, '..') : scriptDirectory;
const { renderStoredFrames } = await import(pathToFileURL(join(repositoryRoot, 'services/render-worker/distributedRenderer.mjs')).href);
const { renderSceneAudioWavNode } = await import(pathToFileURL(join(repositoryRoot, 'src/audio/audioExportNode.mjs')).href);

function makeToneWav({ sampleRate = 22_050, seconds = 5, frequency = 440 } = {}) {
  const frames = sampleRate * seconds;
  const dataBytes = frames * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    const sample = Math.round(Math.sin(2 * Math.PI * frequency * frame / sampleRate) * 0.18 * 32767);
    wav.writeInt16LE(sample, 44 + frame * 2);
  }
  return wav;
}

const fixturePath = process.env.RIM_AUDIO_FIXTURE_PATH ?? '/tmp/first-test-cartoon.rimanim';
const project = JSON.parse(await readFile(fixturePath, 'utf8'));
const scene = project.scenes.find(item => item.id === 'first-test-scene');
assert.ok(scene, 'the canonical five-second cartoon scene exists');

const wav = makeToneWav();
const audioAsset = {
  id: 'ci-audio-tone',
  name: 'CI audio integration tone.wav',
  category: 'audio',
  mimeType: 'audio/wav',
  extension: 'wav',
  bytes: wav.byteLength,
  sha256: createHash('sha256').update(wav).digest('hex'),
  dataBase64: wav.toString('base64'),
  description: 'Deterministic five-second PCM tone used only by the FFmpeg audio integration test.',
  tags: ['ci', 'audio-integration'],
  createdAt: '2026-12-20T00:00:00.000Z',
};
project.assets = [...(project.assets ?? []), audioAsset];
scene.assetIds = [...new Set([...(scene.assetIds ?? []), audioAsset.id])];
scene.audioClips = [{
  id: 'ci-audio-clip',
  assetId: audioAsset.id,
  startFrame: 1,
  durationFrames: scene.durationFrames,
  gain: 0.25,
  pan: 0,
}];

const sourceProjectRaw = JSON.stringify(project);
const projectSha256 = createHash('sha256').update(sourceProjectRaw, 'utf8').digest('hex');
const ownerId = '11111111-1111-4111-8111-111111111111';
const jobId = '33333333-3333-4333-8333-333333333333';
const leaseToken = '55555555-5555-4555-8555-555555555555';
const outputPrefix = ownerId + '/' + project.id + '/' + scene.id + '/renders';
const workspace = await mkdtemp(join(tmpdir(), 'rim-project-mp4-audio-'));
const workerAudioPath = join(workspace, 'worker-audio.wav');
const ffmpegWrapperPath = join(workspace, 'ffmpeg-capture.sh');
const shellQuote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
const realFfmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';
await writeFile(ffmpegWrapperPath, [
  '#!/bin/sh',
  'set -eu',
  'previous=',
  'audio_input=',
  'for argument do',
  '  if [ "$previous" = "-i" ]; then audio_input="$argument"; fi',
  '  previous="$argument"',
  'done',
  'if [ -n "$audio_input" ] && [ -f "$audio_input" ]; then cp "$audio_input" ' + shellQuote(workerAudioPath) + '; fi',
  'exec ' + shellQuote(realFfmpegPath) + ' "$@"',
].join(String.fromCharCode(10)) + String.fromCharCode(10));
await chmod(ffmpegWrapperPath, 0o700);
let uploadedPath = null;
let uploadedBytes = null;

try {
  const sourceMix = renderSceneAudioWavNode(project, scene.id);
  assert.ok(sourceMix?.byteLength > 44, 'the project mixer emits a PCM WAV before the worker encodes it');
  const sourceMixPath = join(workspace, 'source-mix.wav');
  await writeFile(sourceMixPath, sourceMix);
  const sourceProbe = spawnSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,channels,sample_rate,duration,start_time',
    '-of', 'json',
    sourceMixPath,
  ], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  assert.equal(sourceProbe.status, 0, 'ffprobe must inspect the intermediate PCM WAV: ' + sourceProbe.stderr);
  const sourceStream = JSON.parse(sourceProbe.stdout).streams?.find(stream => stream.codec_type === 'audio');
  assert.equal(sourceStream?.codec_name, 'pcm_s16le');
  assert.equal(sourceStream?.channels, 2);
  assert.ok(Math.abs(Number(sourceStream.duration) - 5) < 0.01,
    'the intermediate PCM WAV itself must be five seconds: ' + JSON.stringify(sourceStream));
  const sourceStartTime = Number(sourceStream.start_time ?? 0);
  assert.ok(Math.abs(sourceStartTime) < 0.01,
    'the intermediate PCM WAV must start at scene time zero: ' + JSON.stringify(sourceStream));
  process.stdout.write('PCM-WAV ' + JSON.stringify(sourceStream) + '\\n');
  const result = await renderStoredFrames({
    ownerId,
    projectId: project.id,
    sceneId: scene.id,
    outputPrefix,
    width: project.settings.width,
    height: project.settings.height,
    fps: project.settings.fps,
    frameCount: scene.durationFrames,
    renderMode: 'project',
    sourceProjectRaw,
    projectSha256,
  }, {
    job: { id: jobId, lease_token: leaseToken },
    heartbeat: async () => {},
    signal: new AbortController().signal,
  }, {
    storage: {
      bucket: 'rim-ci-audio-integration',
      async uploadFile(path, filePath, options) {
        assert.equal(options.contentType, 'video/mp4');
        uploadedPath = path;
        uploadedBytes = await readFile(filePath);
      },
    },
    ffmpegPath: ffmpegWrapperPath,
    tempRoot: workspace,
  });

  assert.equal(result.audioIncluded, true, 'project render reports an included audio stream');
  assert.equal(result.audioCodec, 'aac');
  assert.equal(result.audioFormat, 'pcm_s16le_stereo_44100');
  assert.ok(result.audioBytes > 44, 'the project mixer produced a non-empty WAV');
  const workerMix = await readFile(workerAudioPath);
  const workerMixHash = createHash('sha256').update(workerMix).digest('hex');
  const sourceMixHash = createHash('sha256').update(sourceMix).digest('hex');
  const workerMixPath = join(workspace, 'worker-audio.wav');
  const workerProbe = spawnSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate,duration,start_time',
    '-of', 'json', workerMixPath,
  ], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  assert.equal(workerProbe.status, 0, 'ffprobe must inspect the exact WAV handed to FFmpeg: ' + workerProbe.stderr);
  const workerStream = JSON.parse(workerProbe.stdout).streams?.find(stream => stream.codec_name === 'pcm_s16le');
  process.stdout.write('WORKER-PCM-WAV ' + JSON.stringify({ ...workerStream, bytes: workerMix.byteLength, sha256: workerMixHash, identicalToPreflight: workerMixHash === sourceMixHash }) + '\\n');
  assert.ok(Math.abs(Number(workerStream?.duration) - 5) < 0.01,
    'the exact WAV handed to FFmpeg must span the five-second scene: ' + JSON.stringify(workerStream));
  assert.equal(workerMixHash, sourceMixHash,
    'immutable project validation must not change the deterministic PCM audio mix before encoding');
  assert.ok(uploadedBytes?.byteLength > 0, 'the worker uploaded a non-empty MP4');
  assert.equal(result.bytes, uploadedBytes.byteLength);
  assert.match(uploadedPath, /33333333-3333-4333-8333-333333333333-55555555-5555-4555-8555-555555555555\.mp4$/);

  const outputPath = join(workspace, 'audio-enabled-project.mp4');
  await writeFile(outputPath, uploadedBytes);
  const probe = spawnSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,channels,duration,start_time,nb_frames',
    '-of', 'json',
    outputPath,
  ], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  assert.equal(probe.status, 0, 'ffprobe must inspect the produced MP4: ' + probe.stderr);
  const streams = JSON.parse(probe.stdout).streams ?? [];
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  assert.equal(video?.codec_name, 'h264', 'the MP4 contains an H.264 video stream');
  assert.equal(Number(video?.nb_frames), scene.durationFrames,
    'the duration-capped audio render retains every source video frame');
  assert.equal(audio?.codec_name, 'aac', 'the MP4 contains an AAC audio stream');
  assert.equal(audio?.channels, 2, 'the audio mix is stereo');
  const audioDuration = Number(audio.duration);
  process.stdout.write('MP4-STREAMS ' + JSON.stringify(streams) + '\\n');
  const videoDuration = Number(video.duration);
  assert.ok(audioDuration >= 4.8 && audioDuration <= 5.3, 'AAC duration matches the five-second scene: ' + audio.duration);
  assert.ok(videoDuration >= 4.9 && videoDuration <= 5.2, 'video duration matches the five-second scene: ' + video.duration);
  assert.ok(Math.abs(result.audioDurationSeconds - 5) < 0.01, 'worker metadata reports the complete scene audio duration');

  const decoded = spawnSync('ffmpeg', [
    '-v', 'error', '-i', outputPath, '-map', '0:a:0',
    '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '2', '-ar', '44100', 'pipe:1',
  ], { maxBuffer: 2 * 1024 * 1024 });
  assert.equal(decoded.status, 0, 'FFmpeg must decode the AAC stream to PCM: ' + decoded.stderr?.toString());
  const pcm = Buffer.from(decoded.stdout ?? []);
  assert.ok(pcm.length >= Math.floor(44_100 * 2 * 4.9) * 2, 'decoded stereo PCM spans at least 4.9 seconds');
  let peak = 0, sumSquares = 0, tailSquares = 0;
  const sampleCount = Math.floor(pcm.length / 2);
  const tailStartSample = Math.max(0, sampleCount - 44_100);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = pcm.readInt16LE(index * 2);
    peak = Math.max(peak, Math.abs(sample));
    sumSquares += sample * sample;
    if (index >= tailStartSample) tailSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / sampleCount);
  const tailRms = Math.sqrt(tailSquares / Math.max(1, sampleCount - tailStartSample));
  assert.ok(peak > 500, 'decoded AAC contains non-silent samples (peak=' + peak + ')');
  assert.ok(rms > 100, 'decoded AAC has measurable signal energy (RMS=' + rms.toFixed(1) + ')');
  assert.ok(tailRms > 100, 'decoded AAC retains signal energy in the final 0.5 seconds (RMS=' + tailRms.toFixed(1) + ')');

  process.stdout.write('PASS: immutable .rimanim project → Node PNG frames + PCM WAV mix → real FFmpeg H.264/AAC MP4; ffprobe confirms stereo AAC (' + audioDuration.toFixed(3) + ' s), decoded PCM peak=' + peak + ', RMS=' + rms.toFixed(1) + ', final-0.5s RMS=' + tailRms.toFixed(1) + '.\\n');
} finally {
  await rm(workspace, { recursive: true, force: true });
}
