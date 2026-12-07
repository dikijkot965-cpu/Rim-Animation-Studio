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


export type TimelineVirtualWindow = {
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
};

/** Computes a bounded fixed-row window so large multi-track timelines do not mount every row. */
export function getTimelineVirtualWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = 25,
  overscan = 8,
): TimelineVirtualWindow {
  const total = Number.isFinite(totalRows) ? Math.max(0, Math.floor(totalRows)) : 0;
  const height = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : 25;
  const viewport = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0;
  const offset = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const buffer = Number.isFinite(overscan) ? Math.max(0, Math.floor(overscan)) : 8;
  const start = Math.min(total, Math.max(0, Math.floor(offset / height) - buffer));
  const end = Math.min(total, Math.max(start, Math.ceil((offset + viewport) / height) + buffer));
  return {
    start,
    end,
    topSpacer: start * height,
    bottomSpacer: (total - end) * height,
  };
}


export type TimelineViewportState = {
  top: number;
  height: number;
};

/** Normalizes scroll metrics after viewport/content resize and clamps stale offsets. */
export function getTimelineViewportState(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
): TimelineViewportState {
  const height = Number.isFinite(clientHeight) ? Math.max(0, clientHeight) : 0;
  const content = Number.isFinite(scrollHeight) ? Math.max(0, scrollHeight) : 0;
  const maxTop = Math.max(0, content - height);
  const top = Number.isFinite(scrollTop) ? Math.max(0, Math.min(maxTop, scrollTop)) : 0;
  return { top, height };
}
