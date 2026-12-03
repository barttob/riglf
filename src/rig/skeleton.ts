import { IDENTITY, inverse, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';

/** Parent-first storage. Local matrices map bone coordinates into parent coordinates.
 * A bone extends along local +x from its origin to (length, 0). */
export interface Bone {
  readonly id: string;
  readonly name: string;
  readonly parent: number | null;
  readonly length: number;
  readonly restLocal: Affine;
}

export interface Skeleton {
  readonly bones: readonly Bone[];
  readonly restWorld: readonly Affine[];
  readonly inverseBind: readonly Affine[];
}

/** World here means skeleton space, not the stage's world space. */
export function createSkeleton(bones: readonly Bone[]): Skeleton {
  const ids = new Set<string>();
  const restWorld: Affine[] = [];
  const inverseBind: Affine[] = [];
  const stored: Bone[] = [];
  for (let i = 0; i < bones.length; i++) {
    const bone = bones[i]!;
    if (!bone.id || ids.has(bone.id)) throw new Error('Bone IDs must be nonempty and unique');
    if (bone.parent !== null && (!Number.isInteger(bone.parent) || bone.parent < 0 || bone.parent >= i)) {
      throw new Error('Bones must be parent-first; invalid parents and cycles are not allowed');
    }
    if (!Number.isFinite(bone.length) || bone.length <= 0) throw new Error('Bone length must be positive and finite');
    ids.add(bone.id);
    const restLocal: Affine = Object.freeze([...bone.restLocal]);
    const world = multiply(bone.parent === null ? IDENTITY : restWorld[bone.parent]!, restLocal);
    inverseBind.push(Object.freeze(inverse(world)));
    restWorld.push(Object.freeze(world));
    stored.push(Object.freeze({...bone, restLocal}));
  }
  return Object.freeze({bones:Object.freeze(stored), restWorld:Object.freeze(restWorld), inverseBind:Object.freeze(inverseBind)});
}

/** Absolute local pose matrices, NOT deltas. Omit pose to evaluate the rest configuration. */
export function forwardKinematics(skeleton: Skeleton, pose?: readonly Affine[]): Affine[] {
  if (pose && pose.length !== skeleton.bones.length) throw new Error('Pose must contain one local matrix per bone');
  const world: Affine[] = [];
  for (let i = 0; i < skeleton.bones.length; i++) {
    const bone = skeleton.bones[i]!;
    const local = pose ? pose[i]! : bone.restLocal;
    if (!local.every(Number.isFinite)) throw new Error('Pose matrices must be finite');
    world.push(multiply(bone.parent === null ? IDENTITY : world[bone.parent]!, local));
  }
  return world;
}
