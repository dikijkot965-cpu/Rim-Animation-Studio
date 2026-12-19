/**
 * Evaluate a sorted or unsorted automation lane at an absolute scene frame.
 * Values are held outside the first/last key and linearly interpolated between keys.
 * @param {{frame:number,value:number}[] | undefined} points
 * @param {number} frame
 * @param {number} fallback
 */
export function evaluateAudioAutomation(points, frame, fallback) {
  if (!Array.isArray(points) || points.length === 0) return fallback;
  const keys = [...points].sort((a, b) => a.frame - b.frame);
  if (frame <= keys[0].frame) return keys[0].value;
  const last = keys[keys.length - 1];
  if (frame >= last.frame) return last.value;
  for (let index = 1; index < keys.length; index += 1) {
    const right = keys[index];
    if (frame > right.frame) continue;
    const left = keys[index - 1];
    const progress = (frame - left.frame) / (right.frame - left.frame);
    return left.value + (right.value - left.value) * progress;
  }
  return last.value;
}

/**
 * Schedule a track automation lane on a Web Audio AudioParam.
 * @param {AudioParam} parameter
 * @param {{frame:number,value:number}[] | undefined} points
 * @param {number} fallback
 * @param {number} clipStartFrame
 * @param {number} clipEndFrame
 * @param {number} playheadFrame
 * @param {number} scheduledAt
 * @param {number} fps
 * @param {number} [offset]
 * @param {number} [scale]
 * @param {number} [minimum]
 * @param {number} [maximum]
 */
export function scheduleAudioAutomation(parameter, points, fallback, clipStartFrame, clipEndFrame, playheadFrame, scheduledAt, fps, offset = 0, scale = 1, minimum = -Infinity, maximum = Infinity) {
  const startFrame = Math.max(clipStartFrame, playheadFrame);
  const clamp = value => Math.max(minimum, Math.min(maximum, offset + value * scale));
  const initial = clamp(evaluateAudioAutomation(points, startFrame, fallback));
  parameter.setValueAtTime(initial, scheduledAt);
  if (!Array.isArray(points) || fps <= 0) return initial;
  for (const point of [...points].sort((a, b) => a.frame - b.frame)) {
    if (point.frame <= startFrame || point.frame >= clipEndFrame) continue;
    const at = scheduledAt + (point.frame - startFrame) / fps;
    parameter.linearRampToValueAtTime(clamp(point.value), at);
  }
  return initial;
}
