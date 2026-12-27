import { Buffer } from 'node:buffer';
import { analyzeFrameSequence } from './continuityAnalyzer.mjs';
import { analyzeAnimationGraph } from './animationGraph.mjs';
import { analyzeRigStability } from './_shared/src/quality/rigStability.mjs';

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
export function buildSceneReviewPack({ project, scene, sceneId = scene?.id, sceneRevision, sampleCount = 8, renderFrame }) {
  if (!scene || typeof scene !== 'object') throw new TypeError('scene is required');
  if (typeof sceneRevision !== 'string' || !/^[a-f0-9]{64}$/.test(sceneRevision)) throw new TypeError('sceneRevision must be a SHA-256 hex digest');
  if (typeof sceneId !== 'string' || !sceneId.trim()) throw new TypeError('sceneId must be a non-empty string');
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
    if (rendered.width < 1 || rendered.height < 1) throw new RangeError('Rendered frame dimensions must be positive');
    const pixels = rendered.width * rendered.height;
    if (!Number.isSafeInteger(pixels) || pixels > MAX_PIXELS) throw new RangeError('Scene review supports at most 2,097,152 pixels per sampled frame');
    if (dimensions && (dimensions.width !== rendered.width || dimensions.height !== rendered.height)) {
      throw new TypeError('Rendered sample dimensions changed during review');
    }
    dimensions ??= { width: rendered.width, height: rendered.height };
    const expectedBytes = pixels * 4;
    const expectedBase64Length = 4 * Math.ceil(expectedBytes / 3);
    if (rendered.rgba.length !== expectedBase64Length || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(rendered.rgba)) {
      throw new TypeError('Renderer RGBA payload must be canonical base64');
    }
    const data = Buffer.from(rendered.rgba, 'base64');
    if (data.length !== expectedBytes) throw new TypeError('Rendered RGBA byte count does not match frame dimensions');
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_RGBA_BYTES) throw new RangeError('Scene review exceeds the 128 MiB aggregate pixel budget');
    frames.push({ width: rendered.width, height: rendered.height, data });
    samples.push({ frame: frameNumber, objectCount: rendered.objectCount ?? null, rasterOperations: rendered.rasterOperations ?? null });
  }

  if (!project || !Array.isArray(project.characters)) throw new TypeError('project is required for animation graph analysis');
  const animationGraph = analyzeAnimationGraph(project, scene);
  const rigStability = analyzeRigStability(project, scene, framesToRender, dimensions);
  const report = analyzeFrameSequence(frames, {
    maxFrames: MAX_SAMPLES,
    maxPixels: MAX_PIXELS,
    sampleStride: 4,
  });
  const findings = [...report.findings, ...animationGraph.findings, ...rigStability.findings];
  const score = Math.max(0, Math.min(100, 100 - findings.reduce((sum, finding) => sum + ({ high: 18, medium: 9, low: 3, info: 0 }[finding.severity] ?? 0), 0)));
  const grade = score >= 90 ? 'excellent' : score >= 75 ? 'review' : score >= 55 ? 'poor' : 'critical';
  return {
    ...report,
    score, grade,
    summary: { ...report.summary, findings: findings.length, high: findings.filter(item => item.severity === 'high').length, medium: findings.filter(item => item.severity === 'medium').length, rigStability: rigStability.summary },
    findings,
    sceneId,
    sceneRevision,
    sampleFrames: framesToRender,
    samples,
    animationGraph,
    rigStability,
    analysis: 'sampled-rendered-frames-animation-graph-and-rig-stability',
    limitations: [
      ...report.limitations,
      'The review analyzes evenly spaced samples, not every frame; short-lived defects between samples may be missed.',
      'This MCP review is limited to 16 samples and 2,097,152 pixels per sample to bound CPU and memory use.',
      ...animationGraph.limitations,
      ...rigStability.limitations,
    ],
  };
}
