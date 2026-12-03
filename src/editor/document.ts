import { IDENTITY, inverse, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { Point } from '../math/affine.ts';
import {
  EMPTY_RIG, createRigBone, deleteRigBone, editRigBone, renameRigBone, reparentRigBone,
  resetRigPose, rigLocal, setRigLength, setRigLocal,
} from '../rig/authoring.ts';
import type { BoneEdit, RigMode, RigSelection, RigState } from '../rig/authoring.ts';
import type { GroupNode, SceneNode, SvgScene } from '../scene/types.ts';

type Direction = 'forward' | 'backward' | 'front' | 'back';
interface Snapshot {
  readonly scene: SvgScene;
  readonly selection: readonly string[];
  readonly rig: RigState;
  readonly rigSelection: RigSelection | null;
}
interface HistoryEntry {
  readonly label: string;
  readonly before: Snapshot;
  readonly after: Snapshot;
}
interface TransformTarget {
  readonly node: SceneNode;
  readonly parentWorld: Affine;
  readonly parentInverse: Affine;
}
interface Gesture {
  readonly kind: 'artwork';
  readonly label: string;
  readonly before: Snapshot;
  readonly targets: readonly TransformTarget[];
  readonly ancestors: ReadonlySet<string>;
  readonly baselineNodes: ReadonlyMap<string, SceneNode>;
}
interface BoneGesture {
  readonly kind: 'bone';
  readonly label: string;
  readonly before: Snapshot;
  readonly id: string;
  readonly mode: RigMode;
}

const HISTORY_LIMIT = 100;
const EMPTY_SELECTION: readonly string[] = Object.freeze([]);

function sameTransform(a: Affine, b: Affine): boolean {
  return a.every((value, index) => value === b[index]);
}

function validateTransform(matrix: Affine): void {
  if (matrix.length !== 6) throw new Error('An affine transform must contain six numbers');
  // Also checks finite components, determinant and inverse overflow.
  inverse(matrix);
}

/** An immutable artwork scene with selection-aware, bounded command history. */
export class ArtworkDocument {
  private currentScene: SvgScene;
  private selected: readonly string[] = EMPTY_SELECTION;
  private currentRig: RigState = EMPTY_RIG;
  private selectedBone: RigSelection | null = null;
  private currentMode: RigMode = 'setup';
  private nextBoneId = 1;
  private nodeIndex = new Map<string, SceneNode>();
  private parents = new Map<string, string | null>();
  private readonly usedIds = new Set<string>();
  private nextId = 1;
  private readonly past: HistoryEntry[] = [];
  private readonly future: HistoryEntry[] = [];
  private gesture: Gesture | BoneGesture | null = null;

  constructor(scene: SvgScene) {
    this.currentScene = scene;
    this.install(scene);
    for (const id of this.nodeIndex.keys()) this.usedIds.add(id);
    for (const clip of scene.clipPaths) this.usedIds.add(clip.id);
  }

  get scene(): SvgScene { return this.currentScene; }
  get selection(): readonly string[] { return this.selected; }
  get rig(): RigState { return this.currentRig; }
  get rigSelection(): RigSelection | null { return this.selectedBone; }
  get mode(): RigMode { return this.currentMode; }
  get nodes(): ReadonlyMap<string, SceneNode> { return this.nodeIndex; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
  get undoLabel(): string | null { return this.past.at(-1)?.label ?? null; }
  get redoLabel(): string | null { return this.future.at(-1)?.label ?? null; }

  select(ids: readonly string[]): void {
    this.requireIdle();
    const unique = [...new Set(ids)];
    for (const id of unique) this.node(id);
    const selection = unique.length > 1 ? unique.filter(id => id !== this.scene.root.id) : unique;
    this.selected = Object.freeze(selection);
    this.selectedBone = null;
  }

  selectBone(selection: RigSelection | null): void {
    this.requireIdle();
    if (selection) {
      rigLocal(this.rig, selection.id, this.mode);
      if (!['bone', 'joint', 'tip'].includes(selection.part)) throw new Error('Unknown bone selection part');
    }
    this.selectedBone = selection ? Object.freeze({ ...selection }) : null;
    this.selected = EMPTY_SELECTION;
  }

  setMode(mode: RigMode): void {
    this.requireIdle();
    if (mode !== 'setup' && mode !== 'pose') throw new Error('Unknown rig mode');
    this.currentMode = mode;
  }

  createBone(parentId: string | null, start: Point, end: Point): boolean {
    this.requireIdle();
    this.requireSetup();
    const id = `bone-${this.nextBoneId}`;
    const rig = createRigBone(this.rig, id, parentId, start, end);
    this.nextBoneId++;
    return this.replaceRig('Create bone', rig, { id, part: 'bone' });
  }

  renameBone(id: string, name: string): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Rename bone', renameRigBone(this.rig, id, name));
  }

  setBoneLength(id: string, length: number): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Change bone length', setRigLength(this.rig, id, length));
  }

  reparentBone(id: string, parentId: string | null): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Reparent bone', reparentRigBone(this.rig, id, parentId));
  }

  deleteBone(id: string): boolean {
    this.requireIdle();
    this.requireSetup();
    const rig = deleteRigBone(this.rig, id);
    const selection = this.selectedBone && rig.bones.some(bone => bone.id === this.selectedBone!.id) ? this.selectedBone : null;
    return this.replaceRig('Delete bone', rig, selection);
  }

  setBoneLocal(id: string, local: Affine): boolean {
    this.requireIdle();
    return this.replaceRig(this.mode === 'setup' ? 'Transform bone' : 'Pose bone', setRigLocal(this.rig, id, local, this.mode));
  }

  resetPose(): boolean {
    this.requireIdle();
    return this.replaceRig('Reset pose', resetRigPose(this.rig));
  }

  beginBoneGesture(id: string, label: string): void {
    this.requireIdle();
    rigLocal(this.rig, id, this.mode);
    this.gesture = { kind: 'bone', label, before: this.snapshot(), id, mode: this.mode };
  }

  previewBone(edit: BoneEdit): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'bone') throw new Error('No bone gesture is active');
    this.currentRig = editRigBone(gesture.before.rig, gesture.id, gesture.mode, edit);
  }

  parentId(id: string): string | null | undefined { return this.parents.get(id); }

  isHidden(id: string): boolean {
    return this.ancestorFlag(id, node => !node.visible);
  }

  isLocked(id: string): boolean {
    return this.ancestorFlag(id, node => node.locked);
  }

  canEditSelection(): boolean {
    if (this.mode !== 'setup' || !this.selected.length) return false;
    try {
      this.requireEditable(this.selectedRoots(), true);
      return true;
    } catch {
      return false;
    }
  }

  beginGesture(label: string): void {
    this.requireIdle();
    const roots = this.selectedRoots();
    if (!roots.length) throw new Error('Select artwork to transform');
    this.requireEditable(roots, true);
    const targets = roots.map(node => {
      const parentWorld = this.parentWorld(node.id);
      const parentInverse = inverse(parentWorld);
      validateTransform(node.transform);
      return { node, parentWorld, parentInverse };
    });
    const ancestors = this.ancestorsOf(roots.map(node => node.id));
    const baselineNodes = new Map<string, SceneNode>();
    for (const id of ancestors) baselineNodes.set(id, this.node(id));
    for (const node of roots) baselineNodes.set(node.id, node);
    this.gesture = { kind: 'artwork', label, before: this.snapshot(), targets, ancestors, baselineNodes };
  }

  previewTransform(delta: Affine): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'artwork') throw new Error('No artwork gesture is active');
    validateTransform(delta);
    const replacements = new Map<string, readonly SceneNode[]>();
    for (const target of gesture.targets) {
      const transform = sameTransform(delta, IDENTITY) ? target.node.transform : multiply(
        multiply(multiply(target.parentInverse, delta), target.parentWorld), target.node.transform,
      );
      validateTransform(transform);
      const node = sameTransform(transform, target.node.transform) ? target.node : { ...target.node, transform };
      replacements.set(node.id, [node]);
    }
    const updates = new Map<string, SceneNode>();
    const scene = this.rewrite(gesture.before.scene, replacements, gesture.ancestors, updates);
    // Only affected paths are replaced; geometry, clips and untouched subtrees stay shared.
    for (const [id, node] of gesture.baselineNodes) this.nodeIndex.set(id, node);
    for (const [id, node] of updates) this.nodeIndex.set(id, node);
    this.currentScene = scene;
  }

  commitGesture(): boolean {
    const gesture = this.gesture;
    if (!gesture) throw new Error('No artwork gesture is active');
    this.gesture = null;
    if (this.scene === gesture.before.scene && this.rig === gesture.before.rig) return false;
    this.record(gesture.label, gesture.before);
    return true;
  }

  cancelGesture(): void {
    const gesture = this.gesture;
    if (!gesture) return;
    if (gesture.kind === 'artwork') {
      for (const [id, node] of gesture.baselineNodes) this.nodeIndex.set(id, node);
    }
    this.currentScene = gesture.before.scene;
    this.selected = gesture.before.selection;
    this.currentRig = gesture.before.rig;
    this.selectedBone = gesture.before.rigSelection;
    this.gesture = null;
  }

  transform(delta: Affine, label = 'Transform artwork'): boolean {
    this.requireIdle();
    this.requireSetup();
    if (!this.selected.length) return false;
    this.beginGesture(label);
    try {
      this.previewTransform(delta);
      return this.commitGesture();
    } catch (error) {
      this.cancelGesture();
      throw error;
    }
  }

  rename(id: string, name: string): boolean {
    this.requireIdle();
    const node = this.node(id);
    this.requireEditable([node], false);
    if (!name.trim()) throw new Error('Layer name must not be empty');
    if (node.name === name) return false;
    return this.replace('Rename layer', new Map([[id, [{ ...node, name }]]]));
  }

  duplicate(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const clone = (node: SceneNode): SceneNode => {
      const id = this.freshId();
      return node.kind === 'group'
        ? { ...node, id, children: node.children.map(clone) }
        : { ...node, id };
    };
    const replacements = new Map<string, readonly SceneNode[]>();
    const selection: string[] = [];
    for (const node of roots) {
      const copy = clone(node);
      replacements.set(node.id, [node, copy]);
      selection.push(copy.id);
    }
    return this.replace('Duplicate artwork', replacements, selection);
  }

  remove(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    return this.replace('Delete artwork', new Map(roots.map(node => [node.id, []])), EMPTY_SELECTION);
  }

  group(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const parentId = this.parents.get(roots[0]!.id)!;
    if (roots.some(node => this.parents.get(node.id) !== parentId)) {
      throw new Error('Group artwork requires selected siblings with the same parent');
    }
    const parent = this.groupNode(parentId!);
    const selected = new Set(roots.map(node => node.id));
    const children = parent.children.filter(node => selected.has(node.id));
    const group: GroupNode = {
      id: this.freshId(), sourceId: null, name: 'Group', kind: 'group',
      transform: IDENTITY, opacity: 1, visible: true, locked: false,
      paint: parent.paint, clipPath: null, children,
    };
    let inserted = false;
    const grouped: SceneNode[] = [];
    for (const child of parent.children) {
      if (!selected.has(child.id)) grouped.push(child);
      else if (!inserted) { grouped.push(group); inserted = true; }
    }
    return this.replace('Group artwork', new Map([[parent.id, [{ ...parent, children: grouped }]]]), [group.id]);
  }

  ungroup(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const replacements = new Map<string, readonly SceneNode[]>();
    const selection: string[] = [];
    for (const node of roots) {
      if (node.kind !== 'group') throw new Error('Ungroup requires selected groups');
      if (node.opacity !== 1 || node.clipPath !== null) {
        throw new Error('Cannot ungroup artwork with group opacity or a clip without changing compositing');
      }
      validateTransform(this.parentWorld(node.id));
      validateTransform(node.transform);
      const children = node.children.map(child => {
        const transform = multiply(node.transform, child.transform);
        validateTransform(transform);
        selection.push(child.id);
        return sameTransform(transform, child.transform) ? child : { ...child, transform };
      });
      replacements.set(node.id, children);
    }
    return this.replace('Ungroup artwork', replacements, selection);
  }

  reorder(direction: Direction): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const selected = new Set(roots.map(node => node.id));
    const parentIds = new Set(roots.map(node => this.parents.get(node.id)!));
    const replacements = new Map<string, readonly SceneNode[]>();
    for (const id of parentIds) {
      const parent = this.groupNode(id!);
      let children = [...parent.children];
      if (direction === 'front' || direction === 'back') {
        const moving = children.filter(node => selected.has(node.id));
        const staying = children.filter(node => !selected.has(node.id));
        children = direction === 'front' ? [...staying, ...moving] : [...moving, ...staying];
      } else if (direction === 'forward') {
        for (let index = children.length - 2; index >= 0; index--) {
          if (selected.has(children[index]!.id) && !selected.has(children[index + 1]!.id)) {
            [children[index], children[index + 1]] = [children[index + 1]!, children[index]!];
          }
        }
      } else if (direction === 'backward') {
        for (let index = 1; index < children.length; index++) {
          if (selected.has(children[index]!.id) && !selected.has(children[index - 1]!.id)) {
            [children[index], children[index - 1]] = [children[index - 1]!, children[index]!];
          }
        }
      } else {
        throw new Error('Unknown artwork stacking direction');
      }
      if (children.some((child, index) => child !== parent.children[index])) {
        replacements.set(id!, [{ ...parent, children }]);
      }
    }
    const labels = { forward: 'Bring forward', backward: 'Send backward', front: 'Bring to front', back: 'Send to back' };
    return this.replace(labels[direction], replacements);
  }

  setVisible(id: string, value: boolean): boolean {
    this.requireIdle();
    const node = this.managementTarget(id);
    if (node.visible === value) return false;
    return this.replace(value ? 'Show artwork' : 'Hide artwork', new Map([[id, [{ ...node, visible: value }]]]));
  }

  setLocked(id: string, value: boolean): boolean {
    this.requireIdle();
    const node = this.managementTarget(id);
    if (node.locked === value) return false;
    return this.replace(value ? 'Lock artwork' : 'Unlock artwork', new Map([[id, [{ ...node, locked: value }]]]));
  }

  undo(): boolean {
    this.requireIdle();
    const entry = this.past.at(-1);
    if (!entry) return false;
    this.restore(entry.before);
    this.past.pop();
    this.future.push(entry);
    return true;
  }

  redo(): boolean {
    this.requireIdle();
    const entry = this.future.at(-1);
    if (!entry) return false;
    this.restore(entry.after);
    this.future.pop();
    this.past.push(entry);
    return true;
  }

  private requireIdle(): void {
    if (this.gesture) throw new Error(`Finish or cancel the active ${this.gesture.kind} gesture first`);
  }

  private requireSetup(): void {
    if (this.mode !== 'setup') throw new Error('Artwork and bone structure editing requires Setup mode');
  }

  private node(id: string): SceneNode {
    const node = this.nodeIndex.get(id);
    if (!node) throw new Error(`Unknown artwork layer: ${id}`);
    return node;
  }

  private groupNode(id: string): GroupNode {
    const node = this.node(id);
    if (node.kind !== 'group') throw new Error('Artwork parent must be a group');
    return node;
  }

  private managementTarget(id: string): SceneNode {
    this.requireSetup();
    const node = this.node(id);
    if (id === this.scene.root.id) throw new Error('The artwork root is context, not editable');
    return node;
  }

  private ancestorFlag(id: string, flag: (node: SceneNode) => boolean): boolean {
    let node = this.node(id);
    while (true) {
      if (flag(node)) return true;
      const parent = this.parents.get(node.id);
      if (parent == null) return false;
      node = this.node(parent);
    }
  }

  private selectedRoots(): SceneNode[] {
    const selected = new Set(this.selected);
    return this.selected.filter(id => {
      let parent = this.parents.get(id);
      while (parent != null) {
        if (selected.has(parent)) return false;
        parent = this.parents.get(parent);
      }
      return true;
    }).map(id => this.node(id));
  }

  private requireEditable(nodes: readonly SceneNode[], protectDescendants: boolean): void {
    this.requireSetup();
    const checkDescendants = (node: SceneNode): void => {
      if (node.locked) throw new Error(`Artwork layer is locked: ${node.name}`);
      if (node.kind === 'group') for (const child of node.children) checkDescendants(child);
    };
    for (const node of nodes) {
      this.managementTarget(node.id);
      if (this.isHidden(node.id)) throw new Error(`Artwork layer is hidden: ${node.name}`);
      if (this.isLocked(node.id)) throw new Error(`Artwork layer is locked: ${node.name}`);
      if (protectDescendants && node.kind === 'group') checkDescendants(node);
    }
  }

  private parentWorld(id: string): Affine {
    const chain: SceneNode[] = [];
    let parent = this.parents.get(id);
    while (parent != null) {
      chain.push(this.node(parent));
      parent = this.parents.get(parent);
    }
    let world = IDENTITY;
    for (let index = chain.length - 1; index >= 0; index--) {
      validateTransform(chain[index]!.transform);
      world = multiply(world, chain[index]!.transform);
    }
    validateTransform(world);
    return world;
  }

  private ancestorsOf(ids: readonly string[]): Set<string> {
    const ancestors = new Set<string>();
    for (const id of ids) {
      let parent = this.parents.get(id);
      while (parent != null && !ancestors.has(parent)) {
        ancestors.add(parent);
        parent = this.parents.get(parent);
      }
    }
    return ancestors;
  }

  private freshId(): string {
    let id: string;
    do { id = `edit-${this.nextId++}`; } while (this.usedIds.has(id));
    this.usedIds.add(id);
    return id;
  }

  private snapshot(): Snapshot {
    return { scene: this.scene, selection: this.selected, rig: this.rig, rigSelection: this.selectedBone };
  }

  private restore(snapshot: Snapshot): void {
    if (snapshot.scene !== this.scene) this.install(snapshot.scene);
    this.selected = snapshot.selection;
    this.currentRig = snapshot.rig;
    this.selectedBone = snapshot.rigSelection;
  }

  private replaceRig(label: string, rig: RigState, selection = this.selectedBone): boolean {
    if (rig === this.rig) return false;
    const before = this.snapshot();
    this.currentRig = rig;
    this.selectedBone = selection ? Object.freeze({ ...selection }) : null;
    if (selection) this.selected = EMPTY_SELECTION;
    this.record(label, before);
    return true;
  }

  private record(label: string, before: Snapshot): void {
    this.past.push({ label, before, after: this.snapshot() });
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future.length = 0;
  }

  private replace(label: string, replacements: ReadonlyMap<string, readonly SceneNode[]>, selection = this.selected): boolean {
    if (!replacements.size) return false;
    const before = this.snapshot();
    const ancestors = this.ancestorsOf([...replacements.keys()]);
    const scene = this.rewrite(this.scene, replacements, ancestors);
    if (scene === this.scene) return false;
    this.install(scene);
    this.selected = Object.freeze([...selection]);
    this.record(label, before);
    return true;
  }

  private rewrite(
    scene: SvgScene,
    replacements: ReadonlyMap<string, readonly SceneNode[]>,
    ancestors: ReadonlySet<string>,
    updates?: Map<string, SceneNode>,
  ): SvgScene {
    const visit = (group: GroupNode): GroupNode => {
      let children: SceneNode[] | undefined;
      for (let index = 0; index < group.children.length; index++) {
        const child = group.children[index]!;
        let next = replacements.get(child.id);
        const candidate = next?.length === 1 ? next[0]! : child;
        if (candidate.kind === 'group' && ancestors.has(candidate.id)) next = [visit(candidate)];
        if (next && (next.length !== 1 || next[0] !== child)) {
          children ??= group.children.slice(0, index);
          children.push(...next);
          if (updates) for (const node of next) updates.set(node.id, node);
        } else if (children) children.push(child);
      }
      if (!children) return group;
      const result = { ...group, children };
      updates?.set(result.id, result);
      return result;
    };
    // Root replacement is only an internal structural operation on its children.
    const rootReplacement = replacements.get(scene.root.id);
    const root = visit(rootReplacement ? rootReplacement[0] as GroupNode : scene.root);
    return root === scene.root ? scene : { ...scene, root };
  }

  private install(scene: SvgScene): void {
    const nodes = new Map<string, SceneNode>();
    const parents = new Map<string, string | null>();
    const visit = (node: SceneNode, parent: string | null): void => {
      if (nodes.has(node.id)) throw new Error(`Artwork layer IDs must be unique: ${node.id}`);
      nodes.set(node.id, node);
      parents.set(node.id, parent);
      if (node.kind === 'group') for (const child of node.children) visit(child, node.id);
    };
    visit(scene.root, null);
    this.currentScene = scene;
    this.nodeIndex = nodes;
    this.parents = parents;
  }
}
