import type { Keyframe, ObjectKeyframe } from '../core/types';

const clamp01 = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
export type EasingMode = import('../core/types').KeyframeEasing;
export function parseCubicBezier(value: string): [number, number, number, number] | null {
  const match = /^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(value);
  if (!match) return null;
  const controls: [number, number, number, number] = match.slice(1).map(Number) as [number, number, number, number];
  const [x1, y1, x2, y2] = controls;
  if (![x1, y1, x2, y2].every(Number.isFinite)
    || x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1
    || Math.abs(y1) > 10 || Math.abs(y2) > 10) return null;
  return controls;
}
function cubicBezierProgress(progress:number,x1:number,y1:number,x2:number,y2:number):number{
 if(![x1,y1,x2,y2].every(Number.isFinite)||x1<0||x1>1||x2<0||x2>1||Math.abs(y1)>10||Math.abs(y2)>10)throw new RangeError('Cubic Bézier controls require x in [0,1] and y in [-10,10]');
 const t=Math.max(0,Math.min(1,progress)),curve=(u:number,a:number,b:number)=>3*(1-u)*(1-u)*u*a+3*(1-u)*u*u*b+u*u*u,slope=(u:number,a:number,b:number)=>3*(1-u)*(1-u)*a+6*(1-u)*u*(b-a)+3*u*u*(1-b);
 let u=t;for(let i=0;i<8;i++){const e=curve(u,x1,x2)-t,d=slope(u,x1,x2);if(Math.abs(e)<1e-7||Math.abs(d)<1e-7)break;const next=u-e/d;if(next<0||next>1)break;u=next;}
 let lo=0,hi=1;for(let i=0;i<18;i++){const x=curve(u,x1,x2);if(Math.abs(x-t)<1e-7)break;if(x<t)lo=u;else hi=u;u=(lo+hi)/2;}return curve(u,y1,y2);
}

export function applyEasing(progress: number, mode: EasingMode = 'linear'): number {
  const t = clamp01(progress);
  const controls=parseCubicBezier(mode);if(controls)return cubicBezierProgress(t,...controls);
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
  (key.easing === undefined || ['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing) || (typeof key.easing==='string' && parseCubicBezier(key.easing)!==null));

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
  (key.easing === undefined || ['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing) ||
    (typeof key.easing === 'string' && parseCubicBezier(key.easing) !== null));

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
