import type { Point } from '../core/types';

const MIN_ABS_SCALE = 0.0001;

/** Inverts rotation and signed non-uniform scale for a world-space direction. */
export function worldVectorToRigLocal(
  direction: Point,
  rotation: number,
  scaleX: number,
  scaleY: number,
): Point | null {
  if (![direction.x, direction.y, rotation, scaleX, scaleY].every(Number.isFinite) ||
      Math.abs(scaleX) < MIN_ABS_SCALE || Math.abs(scaleY) < MIN_ABS_SCALE) {
    return null;
  }
  const angle = -rotation * Math.PI / 180;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const local = {
    x: (direction.x * cosine - direction.y * sine) / scaleX,
    y: (direction.x * sine + direction.y * cosine) / scaleY,
  };
  return Number.isFinite(local.x) && Number.isFinite(local.y) ? local : null;
}

/** Inverts the root-centred transform used by CanvasStage.drawRig. */
export function screenPointToRigLocal(
  point: Point,
  origin: Point,
  rotation: number,
  scaleX: number,
  scaleY: number,
): Point | null {
  if (![point.x, point.y, origin.x, origin.y, rotation, scaleX, scaleY].every(Number.isFinite) ||
      Math.abs(scaleX) < MIN_ABS_SCALE || Math.abs(scaleY) < MIN_ABS_SCALE) {
    return null;
  }

  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  const angle = -rotation * Math.PI / 180;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const local = {
    x: origin.x + (dx * cosine - dy * sine) / scaleX,
    y: origin.y + (dx * sine + dy * cosine) / scaleY,
  };
  return Number.isFinite(local.x) && Number.isFinite(local.y) ? local : null;
}

/** Converts a screen-space hit radius to rig-local units without losing mirror signs. */
export function rigLocalHitTolerance(
  screenTolerance: number,
  scaleX: number,
  scaleY: number,
  cameraZoom = 1,
): number | null {
  if (![screenTolerance, scaleX, scaleY, cameraZoom].every(Number.isFinite) ||
      screenTolerance < 0 || Math.abs(scaleX) < MIN_ABS_SCALE ||
      Math.abs(scaleY) < MIN_ABS_SCALE || cameraZoom <= 0) {
    return null;
  }
  const tolerance = screenTolerance /
    (Math.min(Math.abs(scaleX), Math.abs(scaleY)) * Math.max(0.1, cameraZoom));
  return Number.isFinite(tolerance) ? tolerance : null;
}
