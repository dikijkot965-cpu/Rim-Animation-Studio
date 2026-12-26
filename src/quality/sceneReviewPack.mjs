import { analyzeFrameSequence } from './continuityAnalyzer.mjs';

const MAX_SAMPLES = 16;
const MAX_PIXELS = 2_097_152;
const MAX_TOTAL_RGBA_BYTES = 128 * 1024 * 1024;

function sampleFrames(durationFrames, sampleCount) {
  if (!Number.isInteger(durationFrames) || durationFrames < 2) throw new TypeError('Scene duration must be at least two frames');
  if (!Number.isInteger(sampleCount) || sampleCount < 2 || sampleCount > MAX_SAMPLES) throw new TypeError('sampleCount must be an integer from 2 to 16');
  const frames = [];
  for (let index = 0; index < sampleCount; index += 1) {
    const frame = 1 + Math.round(index * (durationFrames - 1) / (sampleCount - 1));
    if (frames.at(-1) !== frame) frames.push(frame);
  }
  if (frames.length < 2) throw new TypeError('Scene does not contain enough distinct sample frames');
  return frames;
}

/**
 * Build a deterministic, bounded technical review pack from rendered scene samples.
 * Rendering is injected so the helper can be tested without filesystem or renderer state.
 */
export function buildSceneReviewPack({ scene, sceneId = scene?.id, sceneRevision, sampleCount = 8, renderFrame }) {
  if (!scene || typeof scene !== 'object') throw new TypeError('scene is required');
  if (typeof sceneRevision !== 'string' || !sceneRevision) throw new TypeError('sceneRevision is required');
  if (typeof renderFrame !== 'function') throw new TypeError('renderFrame must be a function');
  const framesToRender = sampleFrames(scene.durationFrames, sampleCount);
  const frames = [];
  const samples = [];
  let totalBytes = 0;
  let dimensions = null;

  for (const frameNumber of framesToRender) {
    const rendered = renderFrame(frameNumber);
    if (!rendered || !Number.isInteger(rendered.width) || !Number.isInteger(rendered.height) || typeof rendered.rgba !== 'string') {
      throw new TypeError('Renderer must return width, height and base64 RGBA data');
    }
    const pixels = rendered.width * rendered.height;
    if (pixels < 1 || pixels > MAX_PIXELS) throw new RangeError('Scene review supports at most 2,097,152 pixels per sampled frame');
    if (dimensions && (dimensions.width !== rendered.width || dimensions.height !== rendered.height)) {
      throw new TypeError('Rendered sample dimensions changed during review');
    }
    dimensions ??= { width: rendered.width, height: rendered.height };
    const data = Buffer.from(rendered.rgba, 'base64');
    if (data.length !== pixels * 4) throw new TypeError('Rendered RGBA byte count does not match frame dimensions');
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_RGBA_BYTES) throw new RangeError('Scene review exceeds the 128 MiB aggregate pixel budget');
    frames.push({ width: rendered.width, height: rendered.height, data: new Uint8Array(data) });
    samples.push({ frame: frameNumber, objectCount: rendered.objectCount ?? null, rasterOperations: rendered.rasterOperations ?? null });
  }

  const report = analyzeFrameSequence(frames, {
    maxFrames: MAX_SAMPLES,
    maxPixels: MAX_PIXELS,
    sampleStride: 4,
  });
  return {
    ...report,
    sceneId,
    sceneRevision,
    sampleFrames: framesToRender,
    samples,
    analysis: 'sampled-rendered-frames',
    limitations: [
      ...report.limitations,
      'The review analyzes evenly spaced samples, not every frame; short-lived defects between samples may be missed.',
      'This MCP review is limited to 16 samples and 2,097,152 pixels per sample to bound CPU and memory use.',
    ],
  };
}
