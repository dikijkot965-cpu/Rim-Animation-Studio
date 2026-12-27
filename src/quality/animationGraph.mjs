const MAX_TRACKS = 2048;

function orderedKeys(keys) {
  return [...(Array.isArray(keys) ? keys : [])]
    .filter(key => key && Number.isInteger(key.frame) && key.frame >= 1)
    .sort((a, b) => a.frame - b.frame);
}

function inspectTrack({ id, kind, keys, durationFrames, fps, observations, tracks }) {
  const ordered = orderedKeys(keys);
  if (!ordered.length) return 0;
  if (tracks.length >= MAX_TRACKS) return ordered.length;
  const linearFrames = [];
  const longSpans = [];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    const current = ordered[index];
    const next = ordered[index + 1];
    const gap = next.frame - current.frame;
    if (gap <= 0) continue;
    if (!current.easing || current.easing === 'linear') linearFrames.push({ from: current.frame, to: next.frame });
    if (gap > Math.max(48, fps * 2)) longSpans.push({ from: current.frame, to: next.frame, durationFrames: gap });
  }
  tracks.push({
    id, kind, keyframeCount: ordered.length,
    startFrame: ordered[0].frame, endFrame: ordered.at(-1).frame,
    linearSegmentCount: linearFrames.length,
    longInterpolationSpans: longSpans,
    coverage: {
      leadingHoldFrames: Math.max(0, ordered[0].frame - 1),
      trailingHoldFrames: Math.max(0, durationFrames - ordered.at(-1).frame),
    },
  });
  for (const segment of longSpans) observations.push({
    type: 'long_interpolation_span', severity: 'info', trackId: id, kind,
    ...segment,
    message: 'Long interval between keys; interpolation is continuous, but inspect whether intermediate motion keys are needed.',
  });
  for (const segment of linearFrames) observations.push({
    type: 'linear_easing', severity: 'info', trackId: id, kind,
    ...segment,
    message: 'This segment uses default or explicit linear interpolation; add easing only when the intended motion requires it.',
  });
  return ordered.length;
}

function inspectPoseLimits({ keys, rig, instanceId, trackId, findings }) {
  if (!rig?.bones?.length) return 0;
  const bones = new Map(rig.bones.map(bone => [bone.id, bone]));
  let checked = 0;
  for (const key of orderedKeys(keys)) {
    for (const [boneId, angle] of Object.entries(key.pose ?? {})) {
      const bone = bones.get(boneId);
      if (!bone || !Number.isFinite(angle)) continue;
      checked += 1;
      if (angle < bone.minRotation || angle > bone.maxRotation) {
        findings.push({
          type: 'pose_joint_limit_violation', severity: 'high',
          characterId: instanceId, trackId, frame: key.frame, boneId, boneName: bone.name,
          value: angle, minimum: bone.minRotation, maximum: bone.maxRotation,
          message: 'Pose rotation exceeds the declared joint limits.',
        });
      }
    }
  }
  return checked;
}

/**
 * Static animation-graph diagnostics. These checks inspect authored tracks only;
 * they do not infer foot contact or claim that long interpolation is a defect.
 */
export function analyzeAnimationGraph(project, scene) {
  if (!project || !scene || !Array.isArray(scene.layers) || !Array.isArray(scene.characters)) {
    throw new TypeError('A validated project and scene are required for animation graph analysis');
  }
  const fps = Number.isInteger(project.settings?.fps) ? project.settings.fps : 24;
  const durationFrames = Number.isInteger(scene.durationFrames) ? scene.durationFrames : 1;
  const tracks = [], findings = [], observations = [];
  let keyframeCount = 0, poseValuesChecked = 0, constraintCount = 0, visemeKeyframeCount = 0;
  const addTrack = (id, kind, keys) => {
    keyframeCount += inspectTrack({ id, kind, keys, durationFrames, fps, observations, tracks });
  };

  for (const layer of scene.layers) {
    for (const object of layer.objects ?? []) addTrack(object.id, 'object-transform', object.keyframes);
  }
  for (const instance of scene.characters) {
    addTrack(instance.id, 'character-transform', instance.keyframes);
    const character = project.characters.find(item => item.id === instance.characterId);
    const rig = character?.skeleton;
    addTrack(instance.id + ':pose', 'character-pose', instance.poseKeyframes);
    poseValuesChecked += inspectPoseLimits({ keys: instance.poseKeyframes, rig, instanceId: instance.id, trackId: instance.id + ':pose', findings });
    for (const layer of instance.animationLayers ?? []) {
      addTrack(instance.id + ':' + layer.id + ':transform', 'animation-layer-transform', layer.transformKeyframes);
      addTrack(instance.id + ':' + layer.id + ':pose', 'animation-layer-pose', layer.poseKeyframes);
      poseValuesChecked += inspectPoseLimits({ keys: layer.poseKeyframes, rig, instanceId: instance.id, trackId: layer.id, findings });
    }
    constraintCount += (instance.constraints ?? []).length;
    visemeKeyframeCount += (instance.mouthKeyframes ?? []).length;
  }
  addTrack('camera', 'camera', scene.camera?.keyframes);
  return {
    schemaVersion: 1,
    durationFrames, fps,
    summary: {
      trackCount: tracks.length, keyframeCount,
      linearSegments: tracks.reduce((sum, track) => sum + track.linearSegmentCount, 0),
      longInterpolationSpans: tracks.reduce((sum, track) => sum + track.longInterpolationSpans.length, 0),
      poseValuesChecked, poseLimitViolations: findings.length,
      constraints: constraintCount, visemeKeyframes: visemeKeyframeCount,
      truncated: tracks.length >= MAX_TRACKS,
    },
    tracks, findings, observations,
    limitations: [
      'Keyframe interpolation remains continuous between authored keys; long spans are review hints, not confirmed timeline holes.',
      'Linear easing is reported for review and is not automatically considered incorrect.',
      'Foot sliding, mesh intersections and out-of-frame conditions require contact/geometry analysis and are not measured by this static graph pass.',
    ],
  };
}
