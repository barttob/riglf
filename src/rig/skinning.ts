import { multiply } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import type { Skeleton } from './skeleton.ts';

export interface Influence { readonly bone: number; readonly weight: number }

/** Precompute once per pose/artwork, not per vertex.
 * artwork local -> bind skeleton -> posed skeleton -> stage world.
 * skeletonToWorld is the current placement of the entire rig. */
export function skinningPalette(
  skeleton: Skeleton,
  poseWorld: readonly Affine[],
  artworkToSkeleton: Affine,
  skeletonToWorld: Affine,
): Affine[] {
  if (poseWorld.length !== skeleton.bones.length) throw new Error('Pose must contain one world matrix per bone');
  return poseWorld.map((pose, i) => multiply(skeletonToWorld,
    multiply(multiply(pose, skeleton.inverseBind[i]!), artworkToSkeleton)));
}

/** Requires 1–4 already-normalized nonnegative influences; weighted.ts owns automatic
 * assignment, duplicate merging, deterministic pruning and unweighted fallback.
 * No matrix or point allocation inside the influence loop. */
export function skinPoint(point: Point, influences: readonly Influence[], palette: readonly Affine[]): Point {
  if (influences.length === 0 || influences.length > 4) throw new Error('Expected one to four influences');
  let x = 0, y = 0, sum = 0;
  for (const influence of influences) {
    const m = palette[influence.bone];
    if (!Number.isInteger(influence.bone) || !m) throw new Error('Influence references an unknown bone');
    if (!Number.isFinite(influence.weight) || influence.weight < 0) throw new Error('Weights must be finite and nonnegative');
    sum += influence.weight;
    x += influence.weight * (m[0]*point.x + m[2]*point.y + m[4]);
    y += influence.weight * (m[1]*point.x + m[3]*point.y + m[5]);
  }
  if (Math.abs(sum - 1) > 1e-8) throw new Error('Weights must sum to one');
  return {x, y};
}
