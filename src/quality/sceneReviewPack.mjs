import { Buffer } from 'node:buffer';
import { analyzeFrameSequence } from './continuityAnalyzer.mjs';
import { analyzeAnimationGraph } from './animationGraph.mjs';
import { analyzeRigStability } from './rigStability.mjs';

const MAX_SAMPLES = 16;
const MAX_PIXELS = 2_097_152;
const MAX_TOTAL_RGBA_BYTES = 128 * 1024 * 1024;

const MOTION_FIELDS = ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'zoom'];

function angularDelta(from, to) {
  return ((to - from + 540) % 360) - 180;
}

function addFrameCandidate(candidates, frame, reason, priority, durationFrames) {
  if (!Number.isInteger(frame) || frame < 1 || frame > durationFrames) return;
  const candidate = candidates.get(frame) ?? { frame, priority: 0, reasons: new Set() };
  candidate.priority = Math.max(candidate.priority, priority);
  candidate.reasons.add(reason);
  candidates.set(frame, candidate);
}

function addTrackCandidates(candidates, keys, trackName, priority, durationFrames) {
  const ordered = [...(Array.isArray(keys) ? keys : [])]
    .filter(key => key && Number.isInteger(key.frame) && key.frame >= 1 && key.frame <= durationFrames)
    .sort((a, b) => a.frame - b.frame);
  for (const key of ordered) addFrameCandidate(candidates, key.frame, trackName + '-keyframe', priority, durationFrames);
  for (let index = 1; index < ordered.length - 1; index += 1) {
    const previous = ordered[index - 1], current = ordered[index], next = ordered[index + 1];
    for (const field of MOTION_FIELDS) {
      const from = previous[field], middle = current[field], to = next[field];
      if (![from, middle, to].every(Number.isFinite)) continue;
      const before = field === 'rotation' ? angularDelta(from, middle) : middle - from;
      const after = field === 'rotation' ? angularDelta(middle, to) : to - middle;
      if (Math.abs(before) > 1e-6 && Math.abs(after) > 1e-6 && before * after < 0) {
        addFrameCandidate(candidates, current.frame, trackName + '-extreme-' + field, priority + 20, durationFrames);
      }
    }
  }
}

function addPoseExtrema(candidates, keys, trackName, priority, durationFrames) {
  const ordered = [...(Array.isArray(keys) ? keys : [])]
    .filter(key => key && Number.isInteger(key.frame) && key.frame >= 1 && key.frame <= durationFrames)
    .sort((a, b) => a.frame - b.frame);
  for (let index = 1; index < ordered.length - 1; index += 1) {
    const previous = ordered[index - 1], current = ordered[index], next = ordered[index + 1];
    const boneIds = new Set([...Object.keys(previous.pose ?? {}), ...Object.keys(current.pose ?? {}), ...Object.keys(next.pose ?? {})]);
    for (const boneId of boneIds) {
      const from = previous.pose?.[boneId], middle = current.pose?.[boneId], to = next.pose?.[boneId];
      if (![from, middle, to].every(Number.isFinite)) continue;
      const before = angularDelta(from, middle), after = angularDelta(middle, to);
      if (Math.abs(before) > 1e-6 && Math.abs(after) > 1e-6 && before * after < 0) {
        addFrameCandidate(candidates, current.frame, trackName + '-extreme-' + boneId, priority + 20, durationFrames);
      }
    }
  }
}

function sampleFrames(scene, sampleCount, markers) {
  const durationFrames = scene.durationFrames;
  if (!Number.isInteger(durationFrames) || durationFrames < 2) throw new TypeError('Scene duration must be at least two frames');
  if (!Number.isInteger(sampleCount) || sampleCount < 2 || sampleCount > MAX_SAMPLES) throw new TypeError('sampleCount must be an integer from 2 to 16');
  if (markers !== undefined) {
    if (!Array.isArray(markers) || markers.length < 2 || markers.length > MAX_SAMPLES || new Set(markers).size !== markers.length) {
      throw new TypeError('markers must contain 2 to 16 unique frame numbers');
    }
    for (const frame of markers) {
      if (!Number.isInteger(frame) || frame < 1 || frame > durationFrames) throw new RangeError('Review marker frame must be inside the scene duration');
    }
    sampleCount = markers.length;
  }
  const candidates = new Map();
  for (const frame of markers ?? []) addFrameCandidate(candidates, frame, 'explicit-review-marker', 2000, durationFrames);
  addFrameCandidate(candidates, 1, 'scene-start', 1000, durationFrames);
  addFrameCandidate(candidates, durationFrames, 'scene-end', 1000, durationFrames);

  for (let index = 0; index < sampleCount; index += 1) {
    const frame = 1 + Math.round(index * (durationFrames - 1) / (sampleCount - 1));
    addFrameCandidate(candidates, frame, 'evenly-spaced', 10, durationFrames);
  }

  for (const layer of scene.layers ?? []) {
    for (const object of layer.objects ?? []) {
      addTrackCandidates(candidates, object.keyframes, 'object-transform', 65, durationFrames);
    }
  }
  for (const instance of scene.characters ?? []) {
    addTrackCandidates(candidates, instance.keyframes, 'character-transform', 70, durationFrames);
    addTrackCandidates(candidates, instance.poseKeyframes, 'character-pose', 80, durationFrames);
    addPoseExtrema(candidates, instance.poseKeyframes, 'character-pose', 80, durationFrames);
    addTrackCandidates(candidates, instance.mouthKeyframes, 'viseme', 65, durationFrames);
    for (const layer of instance.animationLayers ?? []) {
      addTrackCandidates(candidates, layer.transformKeyframes, 'animation-layer-transform', 70, durationFrames);
      addTrackCandidates(candidates, layer.poseKeyframes, 'animation-layer-pose', 80, durationFrames);
      addPoseExtrema(candidates, layer.poseKeyframes, 'animation-layer-pose', 80, durationFrames);
    }
    for (const constraint of instance.constraints ?? []) {
      if (constraint.enabled === false || (constraint.weight ?? 1) <= 0) continue;
      const isContact = constraint.type === 'pin';
      const priority = isContact ? 120 : 60;
      addFrameCandidate(candidates, constraint.startFrame ?? 1, isContact ? 'pin-contact-start' : 'constraint-start', priority, durationFrames);
      addFrameCandidate(candidates, constraint.endFrame ?? durationFrames, isContact ? 'pin-contact-end' : 'constraint-end', priority, durationFrames);
    }
  }
  addTrackCandidates(candidates, scene.camera?.keyframes, 'camera', 75, durationFrames);

  const selected = [...candidates.values()]
    .sort((a, b) => b.priority - a.priority || a.frame - b.frame)
    .slice(0, sampleCount)
    .sort((a, b) => a.frame - b.frame);
  if (selected.length < 2) throw new TypeError('Scene does not contain enough distinct sample frames');
  return {
    frames: selected.map(item => item.frame),
    reasons: Object.fromEntries(selected.map(item => [item.frame, [...item.reasons].sort()])),
  };
}

/**
 * Build a deterministic, bounded technical review pack from rendered scene samples.
 * Rendering is injected so the helper can be tested without filesystem or renderer state.
 */
export function buildSceneReviewPack({ project, scene, sceneId = scene?.id, sceneRevision, sampleCount = 8, markers, renderFrame }) {
  if (!scene || typeof scene !== 'object') throw new TypeError('scene is required');
  if (typeof sceneRevision !== 'string' || !/^[a-f0-9]{64}$/.test(sceneRevision)) throw new TypeError('sceneRevision must be a SHA-256 hex digest');
  if (typeof sceneId !== 'string' || !sceneId.trim()) throw new TypeError('sceneId must be a non-empty string');
  if (typeof renderFrame !== 'function') throw new TypeError('renderFrame must be a function');
  const frameSelection = sampleFrames(scene, sampleCount, markers);
  const framesToRender = frameSelection.frames;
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
    samples.push({ frame: frameNumber, reasons: frameSelection.reasons[frameNumber] ?? [], objectCount: rendered.objectCount ?? null, rasterOperations: rendered.rasterOperations ?? null });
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
    sampleFrameReasons: frameSelection.reasons,
    sampleStrategy: markers ? 'explicit-review-markers' : 'keyframes-contact-boundaries-motion-extrema-plus-even-spacing',
    samples,
    animationGraph,
    rigStability,
    analysis: 'sampled-rendered-frames-animation-graph-and-rig-stability',
    limitations: [
      ...report.limitations,
      'The review prioritizes scene boundaries, authored transform/pose/viseme/camera keys, active pin-contact boundaries, shot markers and numeric motion extrema, then fills remaining slots evenly. It still samples at most 16 frames, so short-lived defects between samples may be missed.',
      'This MCP review is limited to 16 samples and 2,097,152 pixels per sample to bound CPU and memory use.',
      ...animationGraph.limitations,
      ...rigStability.limitations,
    ],
  };
}
