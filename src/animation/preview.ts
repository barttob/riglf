import { IDENTITY, inverse, multiply, transform, transformPoint, type Affine } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import { evaluateRigid, type RigidBindings } from '../rig/binding.ts';
import { evaluateWeighted, type WeightedBindings, type WeightedEvaluation } from '../rig/weighted.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';
import { animationDefaults, decomposeTransform } from './authoring.ts';
import { compileAnimation, type AnimationClip, type ClipEvaluator } from './clips.ts';

export interface PreviewArtwork {
  /** Evaluated parent-local matrix, including independent binding compensation. */
  readonly transform: Affine;
  readonly world: Affine;
  readonly opacity: number;
}
export interface AnimationPreview {
  readonly time: number;
  readonly rig: RigState;
  readonly artwork: ReadonlyMap<string, PreviewArtwork>;
  /** Final artboard-space contours, also used by mesh overlays. */
  readonly weighted: ReadonlyMap<string, WeightedEvaluation>;
  /** Evaluated element-local contours; rendering needs no animation math. */
  readonly weightedLocal: ReadonlyMap<string, WeightedEvaluation>;
}
interface Baseline {
  readonly matrix: Affine;
  readonly trs: Affine;
  readonly residual: Affine;
  readonly inverse: Affine;
}
interface IndexedNode {
  readonly node: SceneNode;
  readonly parent: string | null;
  readonly baseline: Baseline;
}
interface CompiledPreview {
  readonly evaluator: ClipEvaluator;
  readonly bones: ReadonlyMap<string, Baseline>;
  readonly nodes: readonly IndexedNode[];
}
const compiled = new WeakMap<SvgScene, WeakMap<RigState['bones'], WeakMap<AnimationClip, CompiledPreview>>>();
function baseline(matrix: Affine): Baseline {
  const { values, residual } = decomposeTransform(matrix);
  return { matrix, residual, inverse: inverse(matrix),
    trs: transform(values.x, values.y, values.rotation, values.scaleX, values.scaleY) };
}
function compile(scene: SvgScene, rig: RigState, clip: AnimationClip): CompiledPreview {
  let rests = compiled.get(scene);
  if (!rests) { rests = new WeakMap(); compiled.set(scene, rests); }
  let clips = rests.get(rig.bones);
  if (!clips) { clips = new WeakMap(); rests.set(rig.bones, clips); }
  const cached = clips.get(clip);
  if (cached) return cached;
  const evaluator = compileAnimation({ artboardId: scene.root.id,
    defaults: animationDefaults(scene, rig), clips: [clip] })[0]!;
  const nodes: IndexedNode[] = [];
  const visit = (node: SceneNode, parent: string | null): void => {
    nodes.push({ node, parent, baseline: baseline(node.transform) });
    if (node.kind === 'group') for (const child of node.children) visit(child, node.id);
  };
  visit(scene.root, null);
  const result = { evaluator, nodes,
    bones: new Map(rig.bones.map(bone => [bone.id, baseline(bone.restLocal)])) };
  clips.set(clip, result);
  return result;
}
function animatedMatrix(sample: Affine, rest: Baseline): Affine {
  // Reuse the exact authored matrix at baseline: QR roundoff must not cause drift,
  // including when only opacity is tracked or the original matrix contains shear.
  return sample.every((value, index) => value === rest.trs[index])
    ? rest.matrix : multiply(sample, rest.residual);
}
function mapContours(frame: WeightedEvaluation, matrix: Affine): WeightedEvaluation {
  if (matrix === IDENTITY) return frame;
  return { warnings: frame.warnings, parts: frame.parts.map(part => ({ ...part,
    contours: part.contours.map(ring => ring.map(point => transformPoint(matrix, point))),
  })) };
}

/** Read-only shared preview. Absolute local TRS replaces rest TRS, preserving QR residuals.
 * Bone deformation is evaluated first. Artwork animation then applies its local delta
 * relative to the authored local matrix, transported through the bone-evaluated world.
 * Descendants inherit artwork deltas, but independently bound descendants never inherit
 * an ancestor's bone motion twice. Weighted samples receive the same artwork-only warp
 * after skinning, rather than cancelling animation through inverse DOM compensation. */
export function evaluateAnimationPreview(
  scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings,
  clip: AnimationClip, seconds: number, loop = false,
): AnimationPreview {
  const cache = compile(scene, rig, clip);
  const sample = cache.evaluator.evaluate(seconds, loop);
  const pose: Record<string, Affine> = Object.create(null);
  for (const [id, rest] of cache.bones) pose[id] = animatedMatrix(sample.bonePose[id]!, rest);
  const evaluatedRig: RigState = Object.freeze({ bones: rig.bones, pose: Object.freeze(pose) });
  const base = evaluateRigid(scene, evaluatedRig, bindings, 'pose');
  const artwork = new Map<string, PreviewArtwork>();
  const warps = new Map<string, Affine>();
  const weightedFrames = new Map<string, WeightedEvaluation>();
  const weightedLocal = new Map<string, WeightedEvaluation>();
  for (const { node, parent, baseline: rest } of cache.nodes) {
    const values = sample.artwork[node.id]!;
    const local = animatedMatrix(values.transform, rest);
    const inherited = parent === null ? IDENTITY : warps.get(parent)!;
    const baseWorld = base.world(node.id);
    const changed = local !== rest.matrix;
    const warp = changed ? multiply(multiply(multiply(inherited, baseWorld),
      multiply(rest.inverse, local)), inverse(baseWorld)) : inherited;
    const world = warp === IDENTITY ? baseWorld : multiply(warp, baseWorld);
    const parentWorld = parent === null ? IDENTITY : artwork.get(parent)!.world;
    // Unbound nodes retain their exact evaluated local; only rigid attachments need
    // conversion through the animated parent to remove inherited bone transforms.
    const evaluatedLocal = bindings.has(node.id)
      ? multiply(inverse(parentWorld), world) : local;
    artwork.set(node.id, { transform: evaluatedLocal, world, opacity: values.opacity });
    warps.set(node.id, warp);
    const binding = weighted.get(node.id);
    if (binding) {
      if (bindings.has(node.id)) throw new Error(`Invalid weighted artwork layer: ${node.id}`);
      const skinned = evaluateWeighted(binding, evaluatedRig, 'pose');
      weightedFrames.set(node.id, mapContours(skinned, warp));
      weightedLocal.set(node.id, mapContours(skinned, inverse(baseWorld)));
    }
  }
  for (const id of weighted.keys()) {
    if (!weightedFrames.has(id)) throw new Error(`Unknown weighted artwork layer: ${id}`);
  }
  return { time: sample.time, rig: evaluatedRig, artwork, weighted: weightedFrames, weightedLocal };
}
