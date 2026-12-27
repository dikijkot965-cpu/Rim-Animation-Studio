export type LinkedVisemeKeyframe = {
  id: string;
  frame: number;
  viseme: 'rest'|'closed'|'open'|'wide'|'round'|'teeth'|'fv'|'tongue';
  audioClipId?: string;
};
export function shiftLinkedVisemes<T extends LinkedVisemeKeyframe>(keys: T[], clipId: string, deltaFrames: number): T[];
export function cloneLinkedVisemes<T extends LinkedVisemeKeyframe>(keys: T[], sourceClipId: string, targetClipId: string, deltaFrames: number, createId: () => string): T[];
export function splitLinkedVisemes<T extends LinkedVisemeKeyframe>(keys: T[], sourceClipId: string, targetClipId: string, splitFrame: number, createId: () => string): T[];
export function removeLinkedVisemes<T extends LinkedVisemeKeyframe>(keys: T[], clipId: string): T[];
export function trimLinkedVisemes<T extends LinkedVisemeKeyframe>(keys: T[], clipId: string, startFrame: number, endFrame: number, createId: () => string): T[];
export type GeneratedVisemeMergeResult<T extends LinkedVisemeKeyframe, U extends LinkedVisemeKeyframe> = {
  keys: (T | U)[];
  added: U[];
  collisionCount: number;
  droppedForLimit: number;
};
export function mergeGeneratedVisemes<T extends LinkedVisemeKeyframe, U extends LinkedVisemeKeyframe>(
  existingKeys: T[],
  generatedKeys: U[],
  limit?: number,
): GeneratedVisemeMergeResult<T, U>;
