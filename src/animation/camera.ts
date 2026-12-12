import type { CameraSettings, Point } from '../core/types';

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function defaultCamera(width: number, height: number): CameraSettings {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 1;
  return { x: safeWidth / 2, y: safeHeight / 2, zoom: 1, rotation: 0 };
}

export function resolveCamera(camera: CameraSettings | undefined, width: number, height: number): CameraSettings {
  const fallback = defaultCamera(width, height);
  if (!camera) return fallback;
  return { ...camera,
    x: Number.isFinite(camera.x) ? clamp(camera.x, -100_000, 100_000) : fallback.x,
    y: Number.isFinite(camera.y) ? clamp(camera.y, -100_000, 100_000) : fallback.y,
    zoom: Number.isFinite(camera.zoom) ? clamp(camera.zoom, MIN_ZOOM, MAX_ZOOM) : 1,
    rotation: Number.isFinite(camera.rotation) ? clamp(camera.rotation, -360, 360) : 0 };
}

type CameraEasing = NonNullable<CameraSettings['keyframes']>[number]['easing'];
function ease(progress: number, easing: CameraEasing): number {
  const t = Number.isFinite(progress) ? clamp(progress, 0, 1) : 0;
  if (easing === 'ease-in') return t * t;
  if (easing === 'ease-out') return 1 - (1 - t) * (1 - t);
  if (easing === 'ease-in-out') return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
  return t;
}

/** Match the headless renderer: camera keys require unique positive integer frames. */
function normalizeCameraKeys(camera: CameraSettings | undefined): NonNullable<CameraSettings['keyframes']> {
  const keys = camera?.keyframes;
  if (keys === undefined) return [];
  if (!Array.isArray(keys) || keys.length > 1000) throw new RangeError('Camera keyframes must contain at most 1,000 entries');
  const seen = new Set<number>();
  for (const key of keys) {
    if (!key || !Number.isInteger(key.frame) || key.frame < 1) {
      throw new TypeError('Camera keyframe frames must be positive integers');
    }
    if (seen.has(key.frame)) throw new RangeError('Camera keyframe frames must be unique positive integers');
    seen.add(key.frame);
    if (key.easing !== undefined && !['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing)) {
      throw new TypeError('Unsupported camera keyframe easing');
    }
    if (![key.x, key.y, key.zoom, key.rotation].every(Number.isFinite) ||
        Math.abs(key.x) > 100_000 || Math.abs(key.y) > 100_000 ||
        key.zoom < MIN_ZOOM || key.zoom > MAX_ZOOM ||
        key.rotation < -360 || key.rotation > 360) {
      throw new RangeError('Camera keyframe values must be finite and within the supported numeric range');
    }
  }
  return [...keys].sort((a, b) => a.frame - b.frame);
}

/** Evaluate a camera track at an exact 1-based frame using shortest-path rotation. */
export function evaluateCamera(camera: CameraSettings | undefined, width: number, height: number, frame = 1): CameraSettings {
  const base = resolveCamera(camera, width, height);
  const keys = normalizeCameraKeys(camera);
  if (!keys.length) return base;
  const safeKey = (key: typeof keys[number]) => ({
    x: clamp(key.x, -100_000, 100_000),
    y: clamp(key.y, -100_000, 100_000),
    zoom: clamp(key.zoom, MIN_ZOOM, MAX_ZOOM),
    rotation: clamp(key.rotation, -360, 360) });
  const at = Number.isFinite(frame) ? frame : keys[0].frame;
  const first = keys[0], last = keys[keys.length - 1];
  if (at <= first.frame) return { ...base, ...safeKey(first) };
  if (at >= last.frame) return { ...base, ...safeKey(last) };
  const rightIndex = keys.findIndex(key => key.frame >= at);
  const left = keys[rightIndex - 1], right = keys[rightIndex];
  const progress = ease((at - left.frame) / (right.frame - left.frame), left.easing);
  const a = safeKey(left), b = safeKey(right);
  let rotationDelta = (b.rotation - a.rotation) % 360;
  if (rotationDelta > 180) rotationDelta -= 360;
  if (rotationDelta < -180) rotationDelta += 360;
  return { ...base, x: a.x + (b.x - a.x) * progress, y: a.y + (b.y - a.y) * progress,
    zoom: a.zoom + (b.zoom - a.zoom) * progress, rotation: a.rotation + rotationDelta * progress };
}

export function applyCameraTransform(context: CanvasRenderingContext2D, camera: CameraSettings | undefined,
  width: number, height: number, frame = 1): void {
  const resolved = evaluateCamera(camera, width, height, frame);
  context.translate(width / 2, height / 2);
  context.rotate(-resolved.rotation * Math.PI / 180);
  context.scale(resolved.zoom, resolved.zoom);
  context.translate(-resolved.x, -resolved.y);
}

export function screenToWorldPoint(point: Point, camera: CameraSettings | undefined,
  width: number, height: number, frame = 1): Point {
  const resolved = evaluateCamera(camera, width, height, frame);
  const dx = (point.x - width / 2) / resolved.zoom;
  const dy = (point.y - height / 2) / resolved.zoom;
  const angle = resolved.rotation * Math.PI / 180;
  return { x: resolved.x + dx * Math.cos(angle) - dy * Math.sin(angle),
    y: resolved.y + dx * Math.sin(angle) + dy * Math.cos(angle) };
}
