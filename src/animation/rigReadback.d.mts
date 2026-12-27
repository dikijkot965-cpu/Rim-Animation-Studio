import type { CharacterDNA, SkeletonRig } from '../core/types';

/** Clone a Character DNA rig with the same bounded proportion lengths used by browser and headless renderers. */
export function getProportionAdjustedRig(character: CharacterDNA): SkeletonRig;
