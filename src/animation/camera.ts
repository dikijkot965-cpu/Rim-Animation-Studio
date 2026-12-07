import type { CameraSettings, Point } from '../core/types';

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;

export function defaultCamera(width: number, height: number): CameraSettings {
  return { x: width / 2, y: height / 2, zoom: 1, rotation: 0 };
}

export function resolveCamera(camera: CameraSettings | undefined, width: number, height: number): CameraSettings {
  const fallback = defaultCamera(width, height);
  if (!camera) return fallback;
  return {
    x: Number.isFinite(camera.x) ? Math.max(-100_000, Math.min(100_000, camera.x)) : fallback.x,
    y: Number.isFinite(camera.y) ? Math.max(-100_000, Math.min(100_000, camera.y)) : fallback.y,
    zoom: Number.isFinite(camera.zoom) ? Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, camera.zoom)) : 1,
    rotation: Number.isFinite(camera.rotation) ? Math.max(-360, Math.min(360, camera.rotation)) : 0,
  };
}

/** Apply a camera transform around the output-frame center. Call inside ctx.save()/restore(). */
export function applyCameraTransform(
  context: CanvasRenderingContext2D,
  camera: CameraSettings | undefined,
  width: number,
  height: number,
): void {
  const resolved = resolveCamera(camera, width, height);
  context.translate(width / 2, height / 2);
  context.rotate(-resolved.rotation * Math.PI / 180);
  context.scale(resolved.zoom, resolved.zoom);
  context.translate(-resolved.x, -resolved.y);
}

/** Convert output-frame coordinates (after fit-to-canvas scaling) back into scene coordinates. */
export function screenToWorldPoint(point: Point, camera: CameraSettings | undefined, width: number, height: number): Point {
  const resolved = resolveCamera(camera, width, height);
  const dx = (point.x - width / 2) / resolved.zoom;
  const dy = (point.y - height / 2) / resolved.zoom;
  const angle = resolved.rotation * Math.PI / 180;
  return {
    x: resolved.x + dx * Math.cos(angle) - dy * Math.sin(angle),
    y: resolved.y + dx * Math.sin(angle) + dy * Math.cos(angle),
  };
}
