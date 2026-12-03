import { IDENTITY, inverse, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { GroupNode, SceneNode, SvgScene } from '../scene/types.ts';
import { evaluateRig } from './authoring.ts';
import type { RigMode, RigState } from './authoring.ts';

export interface RigidBinding {
  readonly nodeId: string;
  readonly boneId: string;
  readonly inverseBind: Affine;
  readonly bindWorld: Affine;
}
export type RigidBindings = ReadonlyMap<string, RigidBinding>;
export const EMPTY_BINDINGS: RigidBindings = Object.freeze(new Map<string, RigidBinding>());
export interface RigidEvaluation {
  local(id: string): Affine;
  world(id: string): Affine;
}
interface SceneIndex {
  readonly nodes: ReadonlyMap<string, SceneNode>;
  readonly parents: ReadonlyMap<string, string | null>;
}
const sceneIndexes = new WeakMap<SvgScene, SceneIndex>();
const offsets = new WeakMap<RigidBinding, Affine>();
const rigWorlds = new WeakMap<RigState, Partial<Record<RigMode, ReadonlyMap<string, Affine>>>>();

function checked(matrix: Affine): Affine {
  if (matrix.length !== 6) throw new Error('An affine transform must contain six numbers');
  inverse(matrix);
  return matrix;
}
function indexScene(scene: SvgScene): SceneIndex {
  const cached = sceneIndexes.get(scene);
  if (cached) return cached;
  const nodes = new Map<string, SceneNode>();
  const parents = new Map<string, string | null>();
  const visit = (node: SceneNode, parent: string | null): void => {
    if (!node.id || nodes.has(node.id)) throw new Error('Artwork layer IDs must be nonempty and unique');
    nodes.set(node.id, node);
    parents.set(node.id, parent);
    if (node.kind === 'group') for (const child of node.children) visit(child, node.id);
  };
  visit(scene.root, null);
  const result = { nodes, parents };
  sceneIndexes.set(scene, result);
  return result;
}
function boneWorlds(rig: RigState, mode: RigMode): ReadonlyMap<string, Affine> {
  let cached = rigWorlds.get(rig);
  if (cached?.[mode]) return cached[mode];
  const worlds = new Map(evaluateRig(rig, mode).map(bone => [bone.id, bone.world]));
  cached ??= {};
  cached[mode] = worlds;
  rigWorlds.set(rig, cached);
  return worlds;
}
function offset(binding: RigidBinding): Affine {
  let result = offsets.get(binding);
  if (!result) {
    checked(binding.inverseBind);
    checked(binding.bindWorld);
    result = checked(multiply(binding.inverseBind, binding.bindWorld));
    offsets.set(binding, result);
  }
  return result;
}

/** Evaluate rigid overrides without changing authored hierarchy, geometry or local matrices. */
export function evaluateRigid(scene: SvgScene, rig: RigState, bindings: RigidBindings, mode: RigMode): RigidEvaluation {
  const { nodes, parents } = indexScene(scene);
  const bones = boneWorlds(rig, mode);
  for (const [id, binding] of bindings) {
    if (id !== binding.nodeId || !nodes.has(id)) throw new Error(`Unknown or mismatched bound artwork layer: ${id}`);
    if (id === scene.root.id) throw new Error('The artwork root cannot be bound');
    if (!bones.has(binding.boneId)) throw new Error(`Unknown binding bone: ${binding.boneId}`);
    offset(binding);
  }
  const worlds = new Map<string, Affine>();
  const locals = new Map<string, Affine>();
  const nodeFor = (id: string): SceneNode => {
    const node = nodes.get(id);
    if (!node) throw new Error(`Unknown artwork layer: ${id}`);
    return node;
  };
  const world = (id: string): Affine => {
    const cached = worlds.get(id);
    if (cached) return cached;
    const node = nodeFor(id);
    const binding = bindings.get(id);
    const parent = parents.get(id)!;
    const result = binding
      ? multiply(bones.get(binding.boneId)!, offset(binding))
      : multiply(parent === null ? IDENTITY : world(parent), checked(node.transform));
    checked(result);
    worlds.set(id, result);
    return result;
  };
  const local = (id: string): Affine => {
    const cached = locals.get(id);
    if (cached) return cached;
    const node = nodeFor(id);
    const parent = parents.get(id)!;
    const result = bindings.has(id)
      ? checked(multiply(inverse(parent === null ? IDENTITY : world(parent)), world(id)))
      : checked(node.transform);
    locals.set(id, result);
    return result;
  };
  // Validate all overrides and the parent inverses they require before a caller publishes state.
  for (const id of bindings.keys()) local(id);
  return { local, world };
}

function sameWorld(a: Affine, b: Affine): boolean {
  return a.every((value, index) => Math.abs(value - b[index]!) <= 1e-12 * Math.max(1, Math.abs(value), Math.abs(b[index]!)));
}

/** Preserve Setup artwork across rest changes, including deletion of a bound bone subtree. */
export function rebindRigidRest(
  scene: SvgScene, oldRig: RigState, newRig: RigState, bindings: RigidBindings,
): { readonly scene: SvgScene; readonly bindings: RigidBindings } {
  if (!bindings.size || oldRig.bones === newRig.bones) return { scene, bindings };
  const oldEvaluation = evaluateRigid(scene, oldRig, bindings, 'setup');
  const oldWorlds = boneWorlds(oldRig, 'setup');
  const newWorlds = boneWorlds(newRig, 'setup');
  let changed: Map<string, RigidBinding> | undefined;
  const detached = new Map<string, Affine>();
  for (const [id, binding] of bindings) {
    const nextWorld = newWorlds.get(binding.boneId);
    if (!nextWorld) {
      changed ??= new Map(bindings);
      changed.delete(id);
      detached.set(id, oldEvaluation.local(id));
    } else if (!sameWorld(oldWorlds.get(binding.boneId)!, nextWorld)) {
      changed ??= new Map(bindings);
      changed.set(id, Object.freeze({
        ...binding, inverseBind: Object.freeze(inverse(nextWorld)), bindWorld: Object.freeze(oldEvaluation.world(id)),
      }));
    }
  }
  const visit = (node: SceneNode): SceneNode => {
    const transform = detached.get(node.id) ?? node.transform;
    if (node.kind !== 'group') return transform === node.transform ? node : { ...node, transform };
    const children = node.children.map(visit);
    return transform === node.transform && children.every((child, index) => child === node.children[index])
      ? node : { ...node, transform, children };
  };
  const root = detached.size ? visit(scene.root) as GroupNode : scene.root;
  const nextScene = root === scene.root ? scene : { ...scene, root };
  const nextBindings = changed ?? bindings;
  evaluateRigid(nextScene, newRig, nextBindings, 'setup');
  return { scene: nextScene, bindings: nextBindings };
}
