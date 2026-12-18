import type { Keyframe, ObjectKeyframe } from '../core/types';

const clamp01 = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
export type EasingMode = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';

export function applyEasing(progress: number, mode: EasingMode = 'linear'): number {
  const t = clamp01(progress);
  switch (mode) {
    case 'ease-in': return t * t;
    case 'ease-out': return 1 - (1 - t) * (1 - t);
    case 'ease-in-out': return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    default: return t;
  }
}

/** Enforce the same strict unique-frame contract as the headless renderer. */
function normalizeTrack<T extends { frame: number }>(keys: readonly T[], isValid: (key: T) => boolean): T[] {
  if (keys.length > 1000) throw new RangeError('Animation track exceeds the 1,000 keyframe limit');
  const seen = new Set<number>();
  for (const key of keys) {
    if (!key || !Number.isInteger(key.frame) || key.frame < 1) {
      throw new TypeError('Animation keyframes must use positive integer frames');
    }
    if (seen.has(key.frame)) throw new RangeError(`Duplicate animation keyframe at frame ${key.frame}`);
    seen.add(key.frame);
    if (!isValid(key)) throw new TypeError(`Animation keyframe at frame ${key.frame} contains invalid or out-of-range transform values`);
  }
  return [...keys].sort((a, b) => a.frame - b.frame);
}

const finiteCharacterTransform = (key: Pick<Keyframe, 'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY' | 'easing'>): boolean =>
  [key.x, key.y, key.rotation].every(value => Number.isFinite(value) && Math.abs(value) <= 100_000) &&
  [key.scaleX, key.scaleY].every(value => Number.isFinite(value) && Math.abs(value) <= 100) &&
  (key.easing === undefined || ['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing));

export function interpolateKeyframes(keys: Keyframe[], frame: number): Omit<Keyframe, 'id' | 'frame'> | null {
  if (!Array.isArray(keys) || keys.length === 0) return null;
  const ordered = normalizeTrack(keys, finiteCharacterTransform);
  if (!ordered.length) return null;
  const at = Number.isFinite(frame) ? frame : ordered[0].frame;
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  if (at <= first.frame) return { x: first.x, y: first.y, rotation: first.rotation, scaleX: first.scaleX, scaleY: first.scaleY };
  if (at >= last.frame) return { x: last.x, y: last.y, rotation: last.rotation, scaleX: last.scaleX, scaleY: last.scaleY };
  const right = ordered.findIndex(key => key.frame >= at);
  const a = ordered[right - 1], b = ordered[right];
  const t = applyEasing((at - a.frame) / (b.frame - a.frame), a.easing ?? 'linear');
  const lerp = (x: number, y: number) => x + (y - x) * t;
  let delta = (b.rotation - a.rotation) % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return { x: lerp(a.x, b.x), y: lerp(a.y, b.y), rotation: a.rotation + delta * t,
    scaleX: lerp(a.scaleX, b.scaleX), scaleY: lerp(a.scaleY, b.scaleY) };
}

export type Transform = { x: number; y: number; rotation: number; scaleX: number; scaleY: number; opacity: number };
const finiteObjectTransform = (key: ObjectKeyframe): boolean =>
  [key.x, key.y, key.rotation].every(value => Number.isFinite(value) && Math.abs(value) <= 100_000) &&
  [key.scaleX, key.scaleY].every(value => Number.isFinite(value) && Math.abs(value) >= 0.01 && Math.abs(value) <= 100) &&
  Number.isFinite(key.opacity) && key.opacity >= 0 && key.opacity <= 1 &&
  (key.easing === undefined || ['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing));

export function interpolateObjectKeyframes(keys: ObjectKeyframe[] | undefined, frame: number, fallback: Transform): Transform {
  if (!Array.isArray(keys) || keys.length === 0) return fallback;
  const ordered = normalizeTrack(keys, finiteObjectTransform);
  if (!ordered.length) return fallback;
  const at = Number.isFinite(frame) ? frame : ordered[0].frame;
  const toTransform = (key: ObjectKeyframe): Transform => ({ x: key.x, y: key.y, rotation: key.rotation,
    scaleX: key.scaleX, scaleY: key.scaleY, opacity: key.opacity });
  const first = ordered[0], last = ordered[ordered.length - 1];
  if (at <= first.frame) return toTransform(first);
  if (at >= last.frame) return toTransform(last);
  const right = ordered.findIndex(key => key.frame >= at);
  const a = ordered[right - 1], b = ordered[right];
  const t = applyEasing((at - a.frame) / (b.frame - a.frame), a.easing ?? 'linear');
  const lerp = (x: number, y: number) => x + (y - x) * t;
  let delta = (b.rotation - a.rotation) % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return { x: lerp(a.x, b.x), y: lerp(a.y, b.y), rotation: a.rotation + delta * t,
    scaleX: lerp(a.scaleX, b.scaleX), scaleY: lerp(a.scaleY, b.scaleY), opacity: lerp(a.opacity, b.opacity) };
}
