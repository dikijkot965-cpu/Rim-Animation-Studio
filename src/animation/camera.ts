import type { CameraSettings, Point } from '../core/types';

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function defaultCamera(width: number, height: number): CameraSettings {
  return { x: width / 2, y: height / 2, zoom: 1, rotation: 0 };
}

export function resolveCamera(camera: CameraSettings | undefined, width: number, height: number): CameraSettings {
  const fallback = defaultCamera(width, height);
  if (!camera) return fallback;
  return {
    ...camera,
    x: Number.isFinite(camera.x) ? clamp(camera.x, -100_000, 100_000) : fallback.x,
    y: Number.isFinite(camera.y) ? clamp(camera.y, -100_000, 100_000) : fallback.y,
    zoom: Number.isFinite(camera.zoom) ? clamp(camera.zoom, MIN_ZOOM, MAX_ZOOM) : 1,
    rotation: Number.isFinite(camera.rotation) ? clamp(camera.rotation, -360, 360) : 0,
  };
}

function ease(progress: number, easing: CameraSettings['keyframes'] extends (infer K)[] | undefined ? K extends { easing?: infer E } ? E : never : never): number {
  if (easing === 'ease-in') return progress * progress;
  if (easing === 'ease-out') return 1 - (1 - progress) * (1 - progress);
  if (easing === 'ease-in-out') return progress < 0.5 ? 2 * progress * progress : 1 - ((-2 * progress + 2) ** 2) / 2;
  return progress;
}

/** Evaluate a camera track at an exact 1-based scene frame. Rotation uses the shortest angular path. */
export function evaluateCamera(camera: CameraSettings | undefined, width: number, height: number, frame = 1): CameraSettings {
  const base = resolveCamera(camera, width, height);
  const keys = [...(camera?.keyframes ?? [])].filter(key => Number.isInteger(key.frame) && key.frame > 0)
    .sort((a, b) => a.frame - b.frame);
  if (!keys.length) return base;
  const safeKey = (key: typeof keys[number]) => ({
    x: clamp(Number.isFinite(key.x) ? key.x : base.x, -100_000, 100_000),
    y: clamp(Number.isFinite(key.y) ? key.y : base.y, -100_000, 100_000),
    zoom: clamp(Number.isFinite(key.zoom) ? key.zoom : 1, MIN_ZOOM, MAX_ZOOM),
    rotation: clamp(Number.isFinite(key.rotation) ? key.rotation : 0, -360, 360),
  });
  const first = keys[0];
  if (frame <= first.frame) return { ...base, ...safeKey(first) };
  const last = keys[keys.length - 1];
  if (frame >= last.frame) return { ...base, ...safeKey(last) };
  const rightIndex = keys.findIndex(key => key.frame >= frame);
  const left = keys[rightIndex - 1];
  const right = keys[rightIndex];
  const progress = ease((frame - left.frame) / (right.frame - left.frame), left.easing);
  const a = safeKey(left);
  const b = safeKey(right);
  let rotationDelta = (b.rotation - a.rotation) % 360;
  if (rotationDelta > 180) rotationDelta -= 360;
  if (rotationDelta < -180) rotationDelta += 360;
  return {
    ...base,
    x: a.x + (b.x - a.x) * progress,
    y: a.y + (b.y - a.y) * progress,
    zoom: a.zoom + (b.zoom - a.zoom) * progress,
    rotation: a.rotation + rotationDelta * progress,
  };
}

/** Apply a frame-evaluated camera transform around the output-frame center. */
export function applyCameraTransform(
  context: CanvasRenderingContext2D,
  camera: CameraSettings | undefined,
  width: number,
  height: number,
  frame = 1,
): void {
  const resolved = evaluateCamera(camera, width, height, frame);
  context.translate(width / 2, height / 2);
  context.rotate(-resolved.rotation * Math.PI / 180);
  context.scale(resolved.zoom, resolved.zoom);
  context.translate(-resolved.x, -resolved.y);
}

/** Convert output-frame coordinates back into scene coordinates using the camera at this frame. */
export function screenToWorldPoint(point: Point, camera: CameraSettings | undefined, width: number, height: number, frame = 1): Point {
  const resolved = evaluateCamera(camera, width, height, frame);
  const dx = (point.x - width / 2) / resolved.zoom;
  const dy = (point.y - height / 2) / resolved.zoom;
  const angle = resolved.rotation * Math.PI / 180;
  return {
    x: resolved.x + dx * Math.cos(angle) - dy * Math.sin(angle),
    y: resolved.y + dx * Math.sin(angle) + dy * Math.cos(angle),
  };
}
