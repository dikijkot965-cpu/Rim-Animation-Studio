import type { SkeletonRig, SkeletonPose, Keyframe } from './types';
export type RigConstraint =
 | { id:string; type:'aim'|'look-at'; boneId:string; target:{x:number;y:number}; targetSpace?:'scene'|'character'; offsetDegrees?:number; weight?:number; enabled?:boolean; startFrame?:number; endFrame?:number }
 | { id:string; type:'pin'; rootBoneId:string; childBoneId:string; target:{x:number;y:number}; targetSpace?:'scene'|'character'; bendDirection?:1|-1; weight?:number; enabled?:boolean; startFrame?:number; endFrame?:number }
 | { id:string; type:'parent'; boneId:string; targetBoneId:string; offsetDegrees?:number; weight?:number; enabled?:boolean; startFrame?:number; endFrame?:number };
export function validateRigConstraints(rig:SkeletonRig,constraints:RigConstraint[]):true;
export function evaluateRigConstraints(rig:SkeletonRig,basePose:SkeletonPose,constraints:RigConstraint[],frame:number,instanceTransform?:Pick<Keyframe,'x'|'y'|'rotation'|'scaleX'|'scaleY'>):SkeletonPose;
