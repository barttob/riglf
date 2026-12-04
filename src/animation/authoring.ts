import { inverse } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';
import type { AnimationDefaults, ArtworkValues, TransformValues } from './clips.ts';

export interface KeyReference {
  readonly track: number;
  readonly time: number;
}

/** QR decomposition: local = translation * rotation * scale * residual shear. */
export function decomposeTransform(matrix: Affine): { values: TransformValues; residual: Affine } {
  inverse(matrix);
  const [a, b, c, d, x, y] = matrix;
  const scaleX = Math.hypot(a, b);
  const rotation = Math.atan2(b, a);
  const scaleY = (a * d - b * c) / scaleX;
  const shear = ((a / scaleX) * c + (b / scaleX) * d) / scaleX;
  if (![scaleX, scaleY, shear].every(Number.isFinite) || scaleX === 0 || scaleY === 0) {
    throw new Error('Animation transform decomposition exceeds numeric range');
  }
  return Object.freeze({
    values: Object.freeze({ x, y, rotation, scaleX, scaleY }),
    residual: Object.freeze([1, 0, shear, 1, 0, 0] as const),
  });
}

/** Authoring baselines always come from rest data, never the transient Pose. */
export function animationDefaults(scene: SvgScene, rig: RigState): AnimationDefaults {
  const bones: Record<string, TransformValues> = Object.create(null);
  for (const bone of rig.bones) bones[bone.id] = decomposeTransform(bone.restLocal).values;
  const artwork: Record<string, ArtworkValues> = Object.create(null);
  const visit = (node: SceneNode): void => {
    artwork[node.id] = Object.freeze({ ...decomposeTransform(node.transform).values, opacity: node.opacity });
    if (node.kind === 'group') for (const child of node.children) visit(child);
  };
  visit(scene.root);
  return Object.freeze({ bones: Object.freeze(bones), artwork: Object.freeze(artwork) });
}
