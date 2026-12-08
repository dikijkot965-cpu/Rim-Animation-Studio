import type { MotionClip, RimProject } from '../core/types';
export function validateMotionClip(value: unknown): MotionClip;
export function saveMotionClip(project: RimProject, clip: MotionClip): RimProject;
export function deleteMotionClip(project: RimProject, clipId: string): RimProject;
export function applyMotionClipToProject(
  project: RimProject,
  sceneId: string,
  instanceId: string,
  clipId: string,
  startFrame: number,
  options?: { loopCount?: number; replaceExisting?: boolean },
): RimProject;
