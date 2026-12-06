import type { Keyframe } from '../core/types';
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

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
export function interpolateKeyframes(keys: Keyframe[], frame: number): Omit<Keyframe, 'id'|'frame'> | null {
  if (!keys.length) return null;
  const ordered = [...keys].sort((a,b) => a.frame-b.frame);
  if (frame <= ordered[0].frame) { const {x,y,rotation,scaleX,scaleY}=ordered[0]; return {x,y,rotation,scaleX,scaleY}; }
  const last = ordered[ordered.length-1];
  if (frame >= last.frame) { const {x,y,rotation,scaleX,scaleY}=last; return {x,y,rotation,scaleX,scaleY}; }
  const rightIndex = ordered.findIndex(k => k.frame >= frame); const a = ordered[rightIndex-1]; const b = ordered[rightIndex];
  const t = clamp01((frame-a.frame)/(b.frame-a.frame));
  const lerp = (x:number,y:number) => x+(y-x)*t;
  let rotationDelta = (b.rotation-a.rotation)%360;
  if(rotationDelta>180)rotationDelta-=360;
  if(rotationDelta< -180)rotationDelta+=360;
  return { x:lerp(a.x,b.x), y:lerp(a.y,b.y), rotation:a.rotation+rotationDelta*t, scaleX:lerp(a.scaleX,b.scaleX), scaleY:lerp(a.scaleY,b.scaleY) };
}


export type Transform = { x:number; y:number; rotation:number; scaleX:number; scaleY:number; opacity:number };
export function interpolateObjectKeyframes(keys: import('../core/types').ObjectKeyframe[] | undefined, frame: number, fallback: Transform): Transform {
  if (!keys?.length) return fallback;
  const ordered = [...keys].sort((a,b)=>a.frame-b.frame);
  const first = ordered[0];
  if (frame <= first.frame) return {x:first.x,y:first.y,rotation:first.rotation,scaleX:first.scaleX,scaleY:first.scaleY,opacity:first.opacity};
  const last = ordered[ordered.length-1];
  if (frame >= last.frame) return {x:last.x,y:last.y,rotation:last.rotation,scaleX:last.scaleX,scaleY:last.scaleY,opacity:last.opacity};
  const right = ordered.findIndex(k=>k.frame>=frame); const a=ordered[right-1], b=ordered[right];
  const t=applyEasing((frame-a.frame)/(b.frame-a.frame),a.easing ?? 'linear'); const lerp=(x:number,y:number)=>x+(y-x)*t;
  let delta=(b.rotation-a.rotation)%360; if(delta>180)delta-=360; if(delta< -180)delta+=360;
  return {x:lerp(a.x,b.x),y:lerp(a.y,b.y),rotation:a.rotation+delta*t,scaleX:lerp(a.scaleX,b.scaleX),scaleY:lerp(a.scaleY,b.scaleY),opacity:lerp(a.opacity,b.opacity)};
}
