export type AudioAutomationPoint = { frame: number; value: number };
export function evaluateAudioAutomation(points: AudioAutomationPoint[] | undefined, frame: number, fallback: number): number;
export function scheduleAudioAutomation(parameter: AudioParam, points: AudioAutomationPoint[] | undefined, fallback: number, clipStartFrame: number, clipEndFrame: number, playheadFrame: number, scheduledAt: number, fps: number, offset?: number, scale?: number, minimum?: number, maximum?: number): number;
