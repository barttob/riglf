import { animationDefaults, decomposeTransform } from './authoring.ts';
import { compileAnimation, type AnimationClip, type TransformValues } from './clips.ts';
import { evaluateAnimationPreview } from './preview.ts';
import { IDENTITY, inverse, multiply, type Affine } from '../math/affine.ts';
import { editRigBone, type BoneEdit, type RigState } from '../rig/authoring.ts';
import type { RigidBindings } from '../rig/binding.ts';
import type { WeightedBindings } from '../rig/weighted.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';

const channels = ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const;

/** Insert a local transform atomically, retaining outgoing easing on existing keys. With `previous`,
 * only channels whose value actually changed are keyed, so a rotation drag never adds X/Y/scale keys. */
export function keyTransform(clip: AnimationClip, target: 'artwork' | 'bone', id: string, time: number, values: TransformValues, previous?: TransformValues): AnimationClip {
  const tracks = [...clip.tracks];
  for (const property of channels) {
    if (previous && Math.abs(values[property] - previous[property]) <= 1e-9 * Math.max(1, Math.abs(previous[property]))) continue;
    const index = tracks.findIndex(track => track.target === target && track.id === id && track.property === property);
    const old = index < 0 ? undefined : tracks[index];
    const easing = old?.keys.find(key => key.time === time)?.easing ?? 'linear';
    const keys = [...(old?.keys.filter(key => key.time !== time) ?? []), { time, value: values[property], easing }].sort((a, b) => a.time - b.time);
    const track = { target, id, property, keys };
    if (index < 0) tracks.push(track); else tracks[index] = track;
  }
  return { ...clip, tracks };
}

function localValues(local: Affine, rest: Affine, previous: Affine, rotation: number, preserveEndpoint = false): TransformValues {
  const residual = decomposeTransform(rest).residual;
  const next = multiply(local, inverse(residual));
  const decomposition = decomposeTransform(next);
  if (!preserveEndpoint && Math.abs(decomposition.residual[2]) > 1e-8) throw new Error('This world-space transform introduces shear. Use local animation channels for this transformed parent.');
  const before = decomposeTransform(multiply(previous, inverse(residual))).values.rotation;
  let delta = decomposition.values.rotation - before;
  delta -= Math.round(delta / (Math.PI * 2)) * Math.PI * 2;
  return { ...decomposition.values, rotation: rotation + delta };
}

function rotationAt(clip: AnimationClip, target: 'artwork' | 'bone', id: string, time: number, fallback: number): number {
  // Evaluate the scalar with the same absolute-time evaluator; a rotation-only matrix preserves
  // the authored unwrapped value only modulo a turn, so use a translated scalar carrier.
  const track = clip.tracks.find(track => track.target === target && track.id === id && track.property === 'rotation');
  if (!track) return fallback;
  const carrier: AnimationClip = { ...clip, tracks: [{ target: 'bone', id: 'value', property: 'x', keys: track.keys }] };
  return compileAnimation({ artboardId: 'scalar', defaults: { artwork: {}, bones: { value: { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } } }, clips: [carrier] })[0]!.evaluate(time).bonePose.value![4];
}

/** Convert a cumulative artboard gesture back into absolute rest-based local clip channels. */
export function stageArtworkKeys(scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings, clip: AnimationClip, time: number, ids: readonly string[], delta: Affine): AnimationClip {
  if (delta.every((value, index) => value === IDENTITY[index])) return clip;
  const frame = evaluateAnimationPreview(scene, rig, bindings, weighted, clip, time);
  const defaults = animationDefaults(scene, rig);
  const nodes = new Map<string, SceneNode>();
  const parents = new Map<string, string | null>();
  const visit = (node: SceneNode, parent: string | null): void => { nodes.set(node.id, node); parents.set(node.id, parent); if (node.kind === 'group') node.children.forEach(child => visit(child, node.id)); };
  visit(scene.root, null);
  const sample = compileAnimation({ artboardId: scene.root.id, defaults, clips: [clip] })[0]!.evaluate(time);
  let result = clip;
  for (const id of ids) {
    let parent = parents.get(id);
    while (parent && !ids.includes(parent)) parent = parents.get(parent);
    if (parent) continue;
    const node = nodes.get(id);
    if (!node || id === scene.root.id) throw new Error('Select editable artwork to animate');
    const local = multiply(sample.artwork[id]!.transform, decomposeTransform(node.transform).residual);
    const world = frame.artwork.get(id)!.world;
    const transport = multiply(world, inverse(local));
    const desired = multiply(multiply(inverse(transport), delta), world);
    const rotation = rotationAt(clip, 'artwork', id, time, defaults.artwork[id]!.rotation);
    result = keyTransform(result, 'artwork', id, time, localValues(desired, node.transform, local, rotation),
      localValues(local, node.transform, local, rotation, true));
  }
  return result;
}

export function stageBoneKeys(scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings, clip: AnimationClip, time: number, id: string, edit: BoneEdit): AnimationClip {
  const frame = evaluateAnimationPreview(scene, rig, bindings, weighted, clip, time);
  const posed = editRigBone(frame.rig, id, 'pose', edit);
  if (posed === frame.rig) return clip;
  const bone = rig.bones.find(bone => bone.id === id)!;
  const rotation = rotationAt(clip, 'bone', id, time, decomposeTransform(bone.restLocal).values.rotation);
  // Endpoint posing authors QR scale/rotation while retaining the fixed rest residual.
  // The residual's first column is identity, so the tip remains exactly reachable.
  return keyTransform(clip, 'bone', id, time, localValues(posed.pose[id]!, bone.restLocal, frame.rig.pose[id]!, rotation, edit.kind === 'endpoint'),
    localValues(frame.rig.pose[id]!, bone.restLocal, frame.rig.pose[id]!, rotation, true));
}

/** Explicit Set key samples the current absolute frame without losing unwrapped rotations. */
export function captureTransformKeys(scene: SvgScene, rig: RigState, clip: AnimationClip, time: number, targets: readonly { target: 'artwork' | 'bone'; id: string }[]): AnimationClip {
  const defaults = animationDefaults(scene, rig);
  const sample = compileAnimation({ artboardId: scene.root.id, defaults, clips: [clip] })[0]!.evaluate(time);
  let result = clip;
  for (const { target, id } of targets) {
    const matrix = target === 'bone' ? sample.bonePose[id]! : sample.artwork[id]!.transform;
    const values = decomposeTransform(matrix).values;
    const fallback = target === 'bone' ? defaults.bones[id]!.rotation : defaults.artwork[id]!.rotation;
    result = keyTransform(result, target, id, time, { ...values, rotation: rotationAt(clip, target, id, time, fallback) });
  }
  return result;
}
