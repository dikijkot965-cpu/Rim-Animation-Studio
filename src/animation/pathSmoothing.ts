import type { Point } from '../core/types';

export type FreehandSmoothingOptions = {
  /** Quadratic samples per rounded corner. */
  subdivisions?: number;
  /** Consecutive samples closer than this are treated as pointer noise. */
  minDistance?: number;
  /** Hard cap on source samples, including hostile/imported input. */
  maxPoints?: number;
};

const DEFAULT_SUBDIVISIONS = 4;
const DEFAULT_MIN_DISTANCE = 0.75;
const DEFAULT_MAX_POINTS = 4096;

/**
 * Produces a deterministic, endpoint-preserving smooth polyline.
 *
 * Each interior sample becomes the control point of a quadratic Bézier corner
 * between adjacent midpoints. This rounds pointer jitter without Catmull-Rom
 * overshoot and keeps the result as ordinary points for Canvas and headless
 * renderers. Input is bounded before expansion.
 */
export function smoothFreehandPath(
  input: readonly Point[],
  options: FreehandSmoothingOptions = {},
): Point[] {
  if (!Array.isArray(input) || input.length === 0) return [];

  const subdivisions = Number.isFinite(options.subdivisions)
    ? Math.max(1, Math.min(16, Math.floor(options.subdivisions!)))
    : DEFAULT_SUBDIVISIONS;
  const minDistance = Number.isFinite(options.minDistance)
    ? Math.max(0, Math.min(100, options.minDistance!))
    : DEFAULT_MIN_DISTANCE;
  const maxPoints = Number.isFinite(options.maxPoints)
    ? Math.max(2, Math.min(4096, Math.floor(options.maxPoints!)))
    : DEFAULT_MAX_POINTS;

  const valid: Point[] = [];
  const append = (point: Point, preserveEndpoint = false) => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const previous = valid[valid.length - 1];
    if (previous && !preserveEndpoint && Math.hypot(point.x - previous.x, point.y - previous.y) < minDistance) return;
    valid.push({ x: point.x, y: point.y });
  };

  if (input.length <= maxPoints) {
    for (let index = 0; index < input.length; index += 1) append(input[index], index === input.length - 1);
  } else {
    // Uniformly retain the complete gesture while preventing unbounded work.
    const stride = (input.length - 1) / (maxPoints - 1);
    for (let index = 0; index < maxPoints; index += 1) {
      append(input[Math.round(index * stride)], index === maxPoints - 1);
    }
  }

  if (valid.length <= 2) return valid;

  const output: Point[] = [valid[0]];
  const push = (point: Point) => {
    const previous = output[output.length - 1];
    if (!previous || Math.hypot(point.x - previous.x, point.y - previous.y) > 1e-6) {
      output.push(point);
    }
  };

  for (let index = 1; index < valid.length - 1; index += 1) {
    const previous = valid[index - 1];
    const control = valid[index];
    const next = valid[index + 1];
    const start = { x: (previous.x + control.x) / 2, y: (previous.y + control.y) / 2 };
    const end = { x: (control.x + next.x) / 2, y: (control.y + next.y) / 2 };
    if (index === 1) push(start);

    for (let step = 1; step <= subdivisions; step += 1) {
      const t = step / subdivisions;
      const inverse = 1 - t;
      push({
        x: inverse * inverse * start.x + 2 * inverse * t * control.x + t * t * end.x,
        y: inverse * inverse * start.y + 2 * inverse * t * control.y + t * t * end.y,
      });
    }
  }

  push(valid[valid.length - 1]);
  return output;
}
