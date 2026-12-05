export type OnionSkinFrame = { frame: number; opacity: number; tint: string };

/** Returns the adjacent frames that can be rendered as non-interactive drawing guides. */
export function getOnionSkinFrames(frame: number, duration: number): OnionSkinFrame[] {
  if (!Number.isFinite(frame) || !Number.isFinite(duration) || duration < 1) return [];
  const maxFrame = Math.floor(duration);
  if (maxFrame < 1) return [];
  const current = Math.max(1, Math.min(maxFrame, Math.floor(frame)));
  const result: OnionSkinFrame[] = [];
  if (current > 1) result.push({ frame: current - 1, opacity: 0.2, tint: '#e07b65' });
  if (current < maxFrame) result.push({ frame: current + 1, opacity: 0.14, tint: '#69b9d0' });
  return result;
}
