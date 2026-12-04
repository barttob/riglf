import { IDENTITY, inverse, multiply, transform, transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { createSkeleton } from './skeleton.ts';
import type { Skeleton } from './skeleton.ts';

export type RigMode = 'setup' | 'pose';
export interface RigBone {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly length: number;
  readonly restLocal: Affine;
  /** Explicit automatic-weighting reach (artboard units) and outer falloff fraction; absent = automatic. */
  readonly influence?: BoneInfluence;
}
export interface BoneInfluence {
  readonly range: number;
  readonly softness: number;
}
export const MAX_BONE_INFLUENCE_RANGE = 1e9;
export interface RigState {
  readonly bones: readonly RigBone[];
  readonly pose: Readonly<Record<string, Affine>>;
}
export interface RigSelection {
  readonly id: string;
  readonly part: 'bone' | 'joint' | 'tip';
}
export type BoneEdit = { readonly kind: 'delta'; readonly delta: Affine }
  | { readonly kind: 'endpoint'; readonly point: Point }
  | { readonly kind: 'local'; readonly local: Affine }
  | { readonly kind: 'length'; readonly length: number };
export interface EvaluatedRigBone {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly length: number;
  readonly world: Affine;
  readonly start: Point;
  readonly end: Point;
}

export const EMPTY_RIG: RigState = Object.freeze({ bones: Object.freeze([]), pose: Object.freeze({}) });
interface CompiledRig {
  readonly byId: ReadonlyMap<string, RigBone>;
  readonly skeleton: Skeleton;
  readonly indices: ReadonlyMap<string, number>;
  readonly children: ReadonlyMap<string, readonly string[]>;
}
const compiledRigs = new WeakMap<readonly RigBone[], CompiledRig>();

function matrix(value: Affine): Affine {
  if (value.length !== 6) throw new Error('An affine transform must contain six numbers');
  inverse(value);
  return Object.isFrozen(value) ? value : Object.freeze([...value]) as Affine;
}
function sameMatrix(a: Affine, b: Affine): boolean {
  return a.every((value, index) => value === b[index]);
}
function point(value: Point): void {
  if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) throw new Error('Bone points must be finite');
}
function length(value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error('Bone length must be positive and finite');
}
/** Set parent-space tip distance without changing translation, transverse scale, or shear. */
function stretchLocal(local: Affine, boneLength: number, distance: number): Affine {
  length(distance);
  const scale = distance / (boneLength * Math.hypot(local[0], local[1]));
  return [local[0] * scale, local[1] * scale, local[2], local[3], local[4], local[5]];
}
function compile(bones: readonly RigBone[]): CompiledRig {
  const cached = compiledRigs.get(bones);
  if (cached) return cached;
  const byId = new Map<string, RigBone>();
  const children = new Map<string, string[]>();
  for (const bone of bones) {
    if (!bone.id || byId.has(bone.id)) throw new Error('Bone IDs must be nonempty and unique');
    if (!bone.name.trim()) throw new Error('Bone name must not be empty');
    length(bone.length);
    if (bone.restLocal.length !== 6) throw new Error('An affine transform must contain six numbers');
    byId.set(bone.id, bone);
    children.set(bone.id, []);
  }
  for (const bone of bones) {
    if (bone.parentId !== null) {
      const siblings = children.get(bone.parentId);
      if (!siblings) throw new Error(`Unknown bone parent: ${bone.parentId}`);
      siblings.push(bone.id);
    }
  }
  const indices = new Map<string, number>();
  const visiting = new Set<string>();
  const ordered: RigBone[] = [];
  const visit = (bone: RigBone): void => {
    if (indices.has(bone.id)) return;
    if (visiting.has(bone.id)) throw new Error('Bone hierarchy must not contain cycles');
    visiting.add(bone.id);
    if (bone.parentId !== null) visit(byId.get(bone.parentId)!);
    visiting.delete(bone.id);
    indices.set(bone.id, ordered.length);
    ordered.push(bone);
  };
  for (const bone of bones) visit(bone);
  const skeleton = createSkeleton(ordered.map(bone => ({
    ...bone, parent: bone.parentId === null ? null : indices.get(bone.parentId)!,
  })));
  const compiled = { skeleton, indices, children, byId };
  compiledRigs.set(bones, compiled);
  return compiled;
}
function boneFor(rig: RigState, id: string): RigBone {
  const bone = compile(rig.bones).byId.get(id);
  if (!bone) throw new Error(`Unknown bone: ${id}`);
  return bone;
}
export function rigLocal(rig: RigState, id: string, mode: RigMode): Affine {
  const bone = boneFor(rig, id);
  if (mode === 'setup') return bone.restLocal;
  const local = Object.hasOwn(rig.pose, id) ? rig.pose[id] : undefined;
  if (!local) throw new Error(`Missing bone pose: ${id}`);
  return local;
}
/** Pose scale of a parent relative to its rest world, per local axis. Children do not inherit it. */
function frameScale(parentWorld: Affine, parentRest: Affine): readonly [number, number] {
  return [Math.hypot(parentWorld[0], parentWorld[1]) / Math.hypot(parentRest[0], parentRest[1]),
    Math.hypot(parentWorld[2], parentWorld[3]) / Math.hypot(parentRest[2], parentRest[3])];
}
/** Child local → parent-world frame: keep the (stretched) origin, cancel the parent's pose scale. */
function toFrame(local: Affine, [sx, sy]: readonly [number, number]): Affine {
  return [local[0] / sx, local[1] / sy, local[2] / sx, local[3] / sy, local[4], local[5]];
}
function fromFrame(frame: Affine, [sx, sy]: readonly [number, number]): Affine {
  return [frame[0] * sx, frame[1] * sy, frame[2] * sx, frame[3] * sy, frame[4], frame[5]];
}
function parentScale(rig: RigState, parentId: string | null, mode: RigMode): readonly [number, number] {
  if (parentId === null || mode === 'setup') return [1, 1];
  return frameScale(worldFor(rig, parentId, mode), worldFor(rig, parentId, 'setup'));
}
export function evaluateRig(rig: RigState, mode: RigMode): readonly EvaluatedRigBone[] {
  const { skeleton } = compile(rig.bones);
  let world: readonly Affine[] = skeleton.restWorld;
  if (mode === 'pose') {
    // Stretching or scaling a posed bone moves its children's origins (they stay on the tip)
    // without stretching, shearing or resizing the children themselves.
    const posed: Affine[] = [];
    for (const [index, bone] of skeleton.bones.entries()) {
      const local = Object.hasOwn(rig.pose, bone.id) ? rig.pose[bone.id] : undefined;
      if (!local || local.length !== 6) throw new Error(`Missing or invalid bone pose: ${bone.id}`);
      const parent = bone.parent === null ? null : posed[bone.parent]!;
      posed[index] = parent === null ? local
        : multiply(parent, toFrame(local, frameScale(parent, skeleton.restWorld[bone.parent!]!)));
    }
    world = posed;
  }
  return skeleton.bones.map((bone, index) => {
    const localWorld = world[index]!;
    const start = transformPoint(localWorld, { x: 0, y: 0 });
    const end = transformPoint(localWorld, { x: bone.length, y: 0 });
    point(start);
    point(end);
    return {
      id: bone.id, name: bone.name,
      parentId: bone.parent === null ? null : skeleton.bones[bone.parent]!.id,
      length: bone.length, world: localWorld, start, end,
    };
  });
}
export function rigDescendants(rig: RigState, id: string): ReadonlySet<string> {
  boneFor(rig, id);
  const { children } = compile(rig.bones);
  const result = new Set<string>();
  const pending = [...children.get(id)!];
  while (pending.length) {
    const child = pending.pop()!;
    result.add(child);
    pending.push(...children.get(child)!);
  }
  return result;
}
function worldFor(rig: RigState, id: string | null, mode: RigMode): Affine {
  if (id === null) return IDENTITY;
  const compiled = compile(rig.bones);
  const index = compiled.indices.get(id);
  if (index === undefined) throw new Error(`Unknown bone: ${id}`);
  if (mode === 'setup') return compiled.skeleton.restWorld[index]!;
  return evaluateRig(rig, mode)[index]!.world;
}
function state(bones: readonly RigBone[], pose: Readonly<Record<string, Affine>>): RigState {
  const result = Object.freeze({ bones: Object.freeze(bones), pose: Object.freeze(pose) });
  // Validate both worlds before publishing a command or preview, including numeric overflow.
  evaluateRig(result, 'setup');
  evaluateRig(result, 'pose');
  return result;
}
function replaceBone(rig: RigState, id: string, replacement: RigBone, pose = rig.pose): RigState {
  return state(rig.bones.map(bone => bone.id === id ? Object.freeze(replacement) : bone), pose);
}

export function createRigBone(rig: RigState, id: string, parentId: string | null, start: Point, end: Point): RigState {
  point(start);
  point(end);
  if (compile(rig.bones).indices.has(id)) throw new Error(`Duplicate bone: ${id}`);
  const parentRest = worldFor(rig, parentId, 'setup');
  const parentInverse = inverse(parentRest);
  const localStart = parentId === null ? start : { x: boneFor(rig, parentId).length, y: 0 };
  const localEnd = transformPoint(parentInverse, end);
  const dx = localEnd.x - localStart.x, dy = localEnd.y - localStart.y;
  const boneLength = Math.hypot(dx, dy);
  length(boneLength);
  const restLocal = matrix(transform(localStart.x, localStart.y, Math.atan2(dy, dx)));
  const bone: RigBone = Object.freeze({ id, name: `Bone ${id.replace(/^bone-/, '')}`, parentId, length: boneLength, restLocal });
  return state([...rig.bones, bone], { ...rig.pose, [id]: restLocal });
}
export function renameRigBone(rig: RigState, id: string, name: string): RigState {
  const bone = boneFor(rig, id);
  if (!name.trim()) throw new Error('Bone name must not be empty');
  return bone.name === name ? rig : replaceBone(rig, id, { ...bone, name });
}
/** Set or clear (null) a bone's explicit influence envelope. */
export function setRigInfluence(rig: RigState, id: string, influence: BoneInfluence | null): RigState {
  const bone = boneFor(rig, id);
  if (influence && (!Number.isFinite(influence.range) || influence.range <= 0 || influence.range > MAX_BONE_INFLUENCE_RANGE
    || !Number.isFinite(influence.softness) || influence.softness < 0 || influence.softness > 1)) {
    throw new Error(`Bone range must be positive and at most ${MAX_BONE_INFLUENCE_RANGE}; softness must be between zero and one`);
  }
  if (!influence && !bone.influence) return rig;
  if (influence && bone.influence?.range === influence.range && bone.influence.softness === influence.softness) return rig;
  const { influence: _previous, ...rest } = bone;
  return replaceBone(rig, id, influence ? { ...rest, influence: Object.freeze({ range: influence.range, softness: influence.softness }) } : rest);
}
export function setRigLocal(rig: RigState, id: string, local: Affine, mode: RigMode): RigState {
  const bone = boneFor(rig, id);
  const oldLocal = rigLocal(rig, id, mode);
  const stored = matrix(local);
  if (sameMatrix(oldLocal, stored)) return rig;
  if (mode === 'pose') return state(rig.bones, { ...rig.pose, [id]: stored });
  const oldPose = rigLocal(rig, id, 'pose');
  const posed = sameMatrix(oldPose, bone.restLocal)
    ? stored : matrix(multiply(multiply(stored, inverse(bone.restLocal)), oldPose));
  return replaceBone(rig, id, { ...bone, restLocal: stored }, { ...rig.pose, [id]: posed });
}
export function setRigLength(rig: RigState, id: string, value: number): RigState {
  length(value);
  const bone = boneFor(rig, id);
  if (bone.length === value) return rig;
  const pose = { ...rig.pose };
  const bones = rig.bones.map(candidate => {
    if (candidate.id === id) return Object.freeze({ ...candidate, length: value });
    if (candidate.parentId !== id) return candidate;
    const local = candidate.restLocal;
    // Reparent round-trips leave the tip origin a few ulps off; still treat it as connected.
    const tolerance = 1e-9 * Math.max(1, bone.length);
    if (Math.abs(local[4] - bone.length) > tolerance || Math.abs(local[5]) > tolerance) return candidate;
    const restLocal = matrix([local[0], local[1], local[2], local[3], value, 0]);
    const oldPose = rigLocal(rig, candidate.id, 'pose');
    pose[candidate.id] = sameMatrix(oldPose, local)
      ? restLocal : matrix(multiply(multiply(restLocal, inverse(local)), oldPose));
    return Object.freeze({ ...candidate, restLocal });
  });
  return state(bones, pose);
}
export function reparentRigBone(rig: RigState, id: string, parentId: string | null): RigState {
  const bone = boneFor(rig, id);
  if (parentId === id || (parentId !== null && rigDescendants(rig, id).has(parentId))) {
    throw new Error('A bone cannot be parented to itself or its descendants (cycle)');
  }
  if (parentId !== null) boneFor(rig, parentId);
  if (bone.parentId === parentId) return rig;
  const restLocal = matrix(multiply(inverse(worldFor(rig, parentId, 'setup')), worldFor(rig, id, 'setup')));
  const poseLocal = matrix(fromFrame(multiply(inverse(worldFor(rig, parentId, 'pose')), worldFor(rig, id, 'pose')),
    parentScale(rig, parentId, 'pose')));
  return replaceBone(rig, id, { ...bone, parentId, restLocal }, { ...rig.pose, [id]: poseLocal });
}
export function deleteRigBone(rig: RigState, id: string): RigState {
  const removed = new Set([id, ...rigDescendants(rig, id)]);
  const pose = { ...rig.pose };
  for (const removedId of removed) delete pose[removedId];
  return state(rig.bones.filter(bone => !removed.has(bone.id)), pose);
}
export function resetRigPose(rig: RigState): RigState {
  if (rig.bones.every(bone => sameMatrix(bone.restLocal, rigLocal(rig, bone.id, 'pose')))) return rig;
  return state(rig.bones, Object.fromEntries(rig.bones.map(bone => [bone.id, bone.restLocal])));
}
export function editRigBone(rig: RigState, id: string, mode: RigMode, edit: BoneEdit): RigState {
  if (edit.kind === 'local') return setRigLocal(rig, id, edit.local, mode);
  if (edit.kind === 'length') {
    if (mode === 'setup') return setRigLength(rig, id, edit.length);
    return setRigLocal(rig, id, stretchLocal(rigLocal(rig, id, mode), boneFor(rig, id).length, edit.length), mode);
  }
  const bone = boneFor(rig, id);
  // Geometry below works in the parent's world frame; fromFrame restores the stored local.
  const scale = parentScale(rig, bone.parentId, mode);
  const local = toFrame(rigLocal(rig, id, mode), scale);
  const parent = worldFor(rig, bone.parentId, mode);
  if (edit.kind === 'delta') {
    matrix(edit.delta);
    if (sameMatrix(edit.delta, IDENTITY)) return rig;
    return setRigLocal(rig, id, fromFrame(multiply(multiply(multiply(inverse(parent), edit.delta), parent), local), scale), mode);
  }
  point(edit.point);
  const world = multiply(parent, local);
  const oldEndpoint = transformPoint(world, { x: bone.length, y: 0 });
  if (edit.point.x === oldEndpoint.x && edit.point.y === oldEndpoint.y) return rig;
  const endpoint = transformPoint(inverse(parent), edit.point);
  const dx = endpoint.x - local[4], dy = endpoint.y - local[5];
  const distance = Math.hypot(dx, dy);
  length(distance);
  const rotation = Math.atan2(dy, dx) - Math.atan2(local[1], local[0]);
  const rotated = multiply(transform(0, 0, rotation), [local[0], local[1], local[2], local[3], 0, 0]);
  const rotatedLocal: Affine = [rotated[0], rotated[1], rotated[2], rotated[3], local[4], local[5]];
  // Child origins remain in this bone's local frame, so connected children inherit its stretched tip.
  if (mode === 'pose') return setRigLocal(rig, id, fromFrame(stretchLocal(rotatedLocal, bone.length, distance), scale), mode);
  const next = setRigLocal(rig, id, rotatedLocal, mode);
  return setRigLength(next, id, distance / Math.hypot(local[0], local[1]));
}
