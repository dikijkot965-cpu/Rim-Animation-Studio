/** Converts a pointer position on a timeline lane into a one-based scene frame. */
export function frameFromTimelinePosition(
  clientX: number,
  left: number,
  width: number,
  durationFrames: number,
): number {
  if (!Number.isFinite(durationFrames) || durationFrames <= 1) return 1;
  if (!Number.isFinite(clientX) || !Number.isFinite(left) || !Number.isFinite(width) || width <= 0) return 1;
  const progress = Math.max(0, Math.min(1, (clientX - left) / width));
  return Math.round(1 + progress * (durationFrames - 1));
}

/** Keeps keyboard-driven timeline navigation inside the scene. */
export function stepTimelineFrame(frame: number, delta: number, durationFrames: number): number {
  const duration = Number.isFinite(durationFrames) ? Math.max(1, Math.floor(durationFrames)) : 1;
  const current = Number.isFinite(frame) ? Math.floor(frame) : 1;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return Math.max(1, Math.min(duration, current + step));
}
