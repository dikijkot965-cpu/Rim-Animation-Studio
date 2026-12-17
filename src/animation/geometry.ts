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

function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared <= Number.EPSILON) return Math.hypot(point.x - start.x, point.y - start.y);
  const projection = Math.max(0, Math.min(1,
    ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (start.x + projection * dx), point.y - (start.y + projection * dy));
}

function isInsideRect(point: Point, left: number, top: number, right: number, bottom: number): boolean {
  return point.x >= left && point.x <= right && point.y >= top && point.y <= bottom;
}

function distanceToRectOutline(point: Point, left: number, top: number, right: number, bottom: number): number {
  const closestX = Math.max(left, Math.min(right, point.x));
  const closestY = Math.max(top, Math.min(bottom, point.y));
  if (closestX !== point.x || closestY !== point.y) {
    return Math.hypot(point.x - closestX, point.y - closestY);
  }
  return Math.min(point.x - left, right - point.x, point.y - top, bottom - point.y);
}

function hitTestEllipse(point: Point, object: DrawingObject, tolerance: number): boolean {
  const radiusX = Math.abs(object.width) / 2;
  const radiusY = Math.abs(object.height) / 2;
  if (radiusX <= 0 || radiusY <= 0) return false;
  const centerX = object.x + object.width / 2;
  const centerY = object.y + object.height / 2;
  const dx = point.x - centerX;
  const dy = point.y - centerY;
  const normalizedRadius = Math.hypot(dx / radiusX, dy / radiusY);

  if (object.fill !== 'transparent' && normalizedRadius <= 1) return true;
  if (object.stroke === 'transparent' || object.strokeWidth <= 0) return false;

  // Radial distance to the ellipse boundary is stable at the centre and avoids
  // the bounding-box false positives of the former selector implementation.
  const angle = Math.atan2(dy, dx);
  const boundaryRadius = 1 / Math.sqrt(
    (Math.cos(angle) / radiusX) ** 2 + (Math.sin(angle) / radiusY) ** 2,
  );
  return Math.abs(Math.hypot(dx, dy) - boundaryRadius) <= tolerance + object.strokeWidth / 2;
}

/** Hit-tests the actual rendered geometry after inverting the object's frame transform. */
export function hitTestDrawingObject(
  object: DrawingObject,
  frame: number,
  point: Point,
  padding = 0,
): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) ||
      !Number.isFinite(padding) || !Number.isFinite(object.strokeWidth) ||
      object.strokeWidth < 0 || !Number.isFinite(object.x) ||
      !Number.isFinite(object.y) || !Number.isFinite(object.width) ||
      !Number.isFinite(object.height)) {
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
  if (![transform.x, transform.y, transform.rotation, transform.scaleX, transform.scaleY]
    .every(Number.isFinite) || Math.abs(transform.scaleX) < 0.0001 ||
      Math.abs(transform.scaleY) < 0.0001) {
    return false;
  }

  const scaleX = transform.scaleX;
  const scaleY = transform.scaleY;
  const centerX = transform.x + object.width / 2;
  const centerY = transform.y + object.height / 2;
  const dx = point.x - centerX;
  const dy = point.y - centerY;
  const angle = (transform.rotation * Math.PI) / 180;

  // This is the exact inverse order of CanvasStage.drawObject: translate,
  // rotate, scale, then translate into the object's local coordinate system.
  const rotatedX = dx * Math.cos(angle) + dy * Math.sin(angle);
  const rotatedY = -dx * Math.sin(angle) + dy * Math.cos(angle);
  const localPoint = {
    x: rotatedX / scaleX + object.x + object.width / 2,
    y: rotatedY / scaleY + object.y + object.height / 2,
  };
  const tolerance = Math.max(0, padding) / Math.min(Math.abs(scaleX), Math.abs(scaleY));
  const strokeTolerance = tolerance + object.strokeWidth / 2;
  const bounds = getDrawingBounds(object);

  if (localPoint.x < bounds.x - strokeTolerance ||
      localPoint.x > bounds.x + bounds.width + strokeTolerance ||
      localPoint.y < bounds.y - strokeTolerance ||
      localPoint.y > bounds.y + bounds.height + strokeTolerance) {
    return false;
  }

  if (object.kind === 'path') {
    if (object.stroke === 'transparent' || object.strokeWidth <= 0 || !object.points || object.points.length < 2) {
      return false;
    }
    for (let index = 1; index < object.points.length; index += 1) {
      if (distanceToSegment(localPoint, object.points[index - 1], object.points[index]) <= strokeTolerance) {
        return true;
      }
    }
    return false;
  }

  if (object.kind === 'image') return isInsideRect(localPoint, Math.min(object.x, object.x + object.width), Math.min(object.y, object.y + object.height), Math.max(object.x, object.x + object.width), Math.max(object.y, object.y + object.height));
  if (object.kind === 'ellipse') return hitTestEllipse(localPoint, object, tolerance);

  const left = Math.min(object.x, object.x + object.width);
  const right = Math.max(object.x, object.x + object.width);
  const top = Math.min(object.y, object.y + object.height);
  const bottom = Math.max(object.y, object.y + object.height);
  if (object.fill !== 'transparent' && isInsideRect(localPoint, left, top, right, bottom)) return true;
  if (object.stroke === 'transparent' || object.strokeWidth <= 0) return false;
  return distanceToRectOutline(localPoint, left, top, right, bottom) <= strokeTolerance;
}
