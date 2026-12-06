export type OnionSkinFrame = { frame: number; opacity: number; tint: string };
export type OnionSkinOptions = {
  beforeFrames?: number;
  afterFrames?: number;
  opacity?: number;
  beforeTint?: string;
  afterTint?: string;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const frameCount = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) ? clamp(Math.floor(value!), 0, 8) : fallback;
const roundOpacity = (value: number) => Math.round(value * 10_000) / 10_000;

/**
 * Returns non-interactive drawing guides around the current frame.
 * Defaults preserve the original one-frame onion skin appearance.
 * Additional frames fade with distance and never cross scene boundaries.
 */
export function getOnionSkinFrames(
  frame: number,
  duration: number,
  options: OnionSkinOptions = {},
): OnionSkinFrame[] {
  if (!Number.isFinite(frame) || !Number.isFinite(duration) || duration < 1) return [];
  const maxFrame = Math.floor(duration);
  if (maxFrame < 1) return [];
  const current = clamp(Math.floor(frame), 1, maxFrame);
  const before = frameCount(options.beforeFrames, 1);
  const after = frameCount(options.afterFrames, 1);
  const opacity = Number.isFinite(options.opacity) ? clamp(options.opacity!, 0, 1) : 0.2;
  const beforeTint = options.beforeTint ?? '#e07b65';
  const afterTint = options.afterTint ?? '#69b9d0';
  const result: OnionSkinFrame[] = [];

  for (let distance = Math.min(before, current - 1); distance >= 1; distance -= 1) {
    const strength = opacity * Math.pow(0.55, distance - 1);
    if (strength > 0) result.push({ frame: current - distance, opacity: roundOpacity(strength), tint: beforeTint });
  }
  for (let distance = 1; distance <= Math.min(after, maxFrame - current); distance += 1) {
    const strength = opacity * 0.7 * Math.pow(0.55, distance - 1);
    if (strength > 0) result.push({ frame: current + distance, opacity: roundOpacity(strength), tint: afterTint });
  }
  return result;
}
