import type { DrawingObject, Point } from '../core/types';
import { interpolateObjectKeyframes } from './interpolate';

export type DrawingBounds = { x: number; y: number; width: number; height: number };

/** Returns the complete local-space bounds, including every point of a freehand path. */
export function getDrawingBounds(object: DrawingObject): DrawingBounds {
  if (object.kind === 'path' && object.points?.length) {
    const bounds = object.points.reduce(
      (value, point) => ({
        minX: Math.min(value.minX, point.x),
        minY: Math.min(value.minY, point.y),
        maxX: Math.max(value.maxX, point.x),
        maxY: Math.max(value.maxY, point.y),
      }),
      {
        minX: Number.POSITIVE_INFINITY,
        minY: Number.POSITIVE_INFINITY,
        maxX: Number.NEGATIVE_INFINITY,
        maxY: Number.NEGATIVE_INFINITY,
      },
    );
    return {
      x: bounds.minX,
      y: bounds.minY,
      width: Math.max(1, bounds.maxX - bounds.minX),
      height: Math.max(1, bounds.maxY - bounds.minY),
    };
  }

  const left = Math.min(object.x, object.x + object.width);
  const top = Math.min(object.y, object.y + object.height);
  return {
    x: left,
    y: top,
    width: Math.max(1, Math.abs(object.width)),
    height: Math.max(1, Math.abs(object.height)),
  };
}

/** Hit-tests a canvas-space point by applying the inverse of the rendered object transform. */
export function hitTestDrawingObject(
  object: DrawingObject,
  frame: number,
  point: Point,
  padding = 0,
): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(padding)) {
    return false;
  }

  const transform = interpolateObjectKeyframes(object.keyframes, frame, {
    x: object.x,
    y: object.y,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: object.opacity,
  });
  const scaleX = Math.max(0.0001, Math.abs(transform.scaleX));
  const scaleY = Math.max(0.0001, Math.abs(transform.scaleY));
  const centerX = transform.x + object.width / 2;
  const centerY = transform.y + object.height / 2;
  const dx = point.x - centerX;
  const dy = point.y - centerY;
  const angle = (transform.rotation * Math.PI) / 180;

  // Inverse rotation followed by inverse scale mirrors CanvasStage.drawObject().
  const rotatedX = dx * Math.cos(angle) + dy * Math.sin(angle);
  const rotatedY = -dx * Math.sin(angle) + dy * Math.cos(angle);
  const localX = rotatedX / transform.scaleX + object.x + object.width / 2;
  const localY = rotatedY / transform.scaleY + object.y + object.height / 2;
  const bounds = getDrawingBounds(object);
  const tolerance = Math.max(0, padding);

  return (
    localX >= bounds.x - tolerance &&
    localX <= bounds.x + bounds.width + tolerance &&
    localY >= bounds.y - tolerance &&
    localY <= bounds.y + bounds.height + tolerance
  );
}
