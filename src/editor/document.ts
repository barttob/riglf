import { animationDefaults } from '../animation/authoring.ts';
import type { KeyReference } from '../animation/authoring.ts';
import { compileAnimation } from '../animation/clips.ts';
import type { AnimationClip, ArtworkValues, ClipEvent, Easing, Keyframe, Track } from '../animation/clips.ts';
import { IDENTITY, inverse, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { Point } from '../math/affine.ts';
import type { ProjectArtboard, ProjectDocument } from '../project/types.ts';
import {
  EMPTY_RIG, createRigBone, deleteRigBone, editRigBone, renameRigBone, reparentRigBone,
  evaluateRig, resetRigPose, rigLocal, setRigInfluence, setRigLength, setRigLocal,
} from '../rig/authoring.ts';
import type { BoneEdit, BoneInfluence, RigMode, RigSelection, RigState } from '../rig/authoring.ts';
import { EMPTY_BINDINGS, evaluateRigid, rebindRigidRest } from '../rig/binding.ts';
import type { RigidBindings, RigidBinding } from '../rig/binding.ts';
import { readRigGuide } from '../rig/guide.ts';
import type { RigGuideReport } from '../rig/guide.ts';
import { automaticWeightSettings, automaticWeightedBinding, createWeightedBinding, EMPTY_WEIGHTED_BINDINGS, MAX_WEIGHTED_SPACING, MIN_WEIGHTED_SPACING, rebindWeightedRest, transformWeighted } from '../rig/weighted.ts';
import type { AutomaticWeightSettings, WeightedBinding, WeightedBindings } from '../rig/weighted.ts';
import { applyWeightStroke, setWeightedVertexWeight } from '../rig/weight-edit.ts';
import type { WeightBrush, WeightVertex } from '../rig/weight-edit.ts';
import type { GroupNode, PathNode, SceneNode, SvgScene } from '../scene/types.ts';

type Direction = 'forward' | 'backward' | 'front' | 'back';
interface Snapshot {
  readonly scene: SvgScene;
  readonly selection: readonly string[];
  readonly rig: RigState;
  readonly bindings: RigidBindings;
  readonly weightedBindings: WeightedBindings;
  readonly rigSelection: RigSelection | null;
  readonly clips: readonly AnimationClip[];
}
interface HistoryEntry {
  readonly label: string;
  readonly before: Snapshot;
  readonly after: Snapshot;
}
interface TransformTarget {
  readonly node: SceneNode;
  readonly parentInverse: Affine;
  readonly world: Affine;
}
interface Gesture {
  readonly kind: 'artwork';
  readonly label: string;
  readonly before: Snapshot;
  readonly targets: readonly TransformTarget[];
  readonly ancestors: ReadonlySet<string>;
  readonly baselineNodes: ReadonlyMap<string, SceneNode>;
  readonly boundWorlds: ReadonlyMap<string, Affine>;
  readonly weightedIds: readonly string[];
}
interface BoneGesture {
  readonly kind: 'bone';
  readonly label: string;
  readonly before: Snapshot;
  readonly id: string;
  readonly mode: RigMode;
}
interface WeightGesture {
  readonly kind: 'weight';
  readonly label: string;
  readonly before: Snapshot;
  readonly nodeId: string;
  readonly boneId: string;
}
interface ClipGesture {
  readonly kind: 'clip';
  readonly label: string;
  readonly before: Snapshot;
  readonly clipId: string;
}

const HISTORY_LIMIT = 100;
const EMPTY_SELECTION: readonly string[] = Object.freeze([]);
const EMPTY_CLIPS: readonly AnimationClip[] = Object.freeze([]);

function sameEasing(a: Easing | undefined, b: Easing | undefined): boolean {
  a ??= 'linear';
  b ??= 'linear';
  return a === b || (typeof a === 'object' && typeof b === 'object'
    && a.kind === b.kind && a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2);
}

function sameClipEvents(a: readonly ClipEvent[] = [], b: readonly ClipEvent[] = []): boolean {
  return a.length === b.length && a.every((event, index) => event.time === b[index]!.time && event.name === b[index]!.name);
}

function sameClip(a: AnimationClip, b: AnimationClip): boolean {
  return a.id === b.id && a.name === b.name && a.duration === b.duration && a.tracks.length === b.tracks.length
    && sameClipEvents(a.events, b.events)
    && a.tracks.every((track, index) => {
      const other = b.tracks[index]!;
      return track.target === other.target && track.id === other.id && track.property === other.property
        && track.keys.length === other.keys.length && track.keys.every((key, keyIndex) => {
          const otherKey = other.keys[keyIndex]!;
          return key.time === otherKey.time && key.value === otherKey.value && sameEasing(key.easing, otherKey.easing);
        });
    });
}

function freezeClip(clip: AnimationClip): AnimationClip {
  const { events, ...settings } = clip;
  return Object.freeze({ ...settings,
    ...(events?.length ? { events: Object.freeze(events.map(event => Object.freeze({ ...event }))) } : {}),
    tracks: Object.freeze(clip.tracks.map(track => Object.freeze({
    ...track, keys: Object.freeze(track.keys.map(key => Object.freeze({
      time: key.time, value: key.value,
      easing: typeof key.easing === 'object' ? Object.freeze({ ...key.easing }) : key.easing ?? 'linear',
    }))),
  }))) });
}

function referencedKeys(clip: AnimationClip, references: readonly KeyReference[]): Map<number, Set<number>> {
  const selected = new Map<number, Set<number>>();
  for (const reference of references) {
    const track = Number.isInteger(reference.track) ? clip.tracks[reference.track] : undefined;
    if (!track || !track.keys.some(key => key.time === reference.time)) throw new Error('Unknown animation key');
    let times = selected.get(reference.track);
    if (!times) { times = new Set(); selected.set(reference.track, times); }
    times.add(reference.time);
  }
  return selected;
}

function sameTransform(a: Affine, b: Affine): boolean {
  return a.every((value, index) => value === b[index]);
}

function validateTransform(matrix: Affine): void {
  if (matrix.length !== 6) throw new Error('An affine transform must contain six numbers');
  // Also checks finite components, determinant and inverse overflow.
  inverse(matrix);
}

function sameWeightedBinding(a: WeightedBinding, b: WeightedBinding): boolean {
  return a.spacing === b.spacing
    && (a.manual?.length ?? 0) === (b.manual?.length ?? 0)
    && (a.manual?.every((key, index) => key === b.manual?.[index]) ?? true)
    && (a.automatic === b.automatic || (!!a.automatic && !!b.automatic
      && a.automatic.preset === b.automatic.preset && a.automatic.blend === b.automatic.blend
      && a.automatic.bones.length === b.automatic.bones.length
      && a.automatic.bones.every((bone, index) => {
        const other = b.automatic!.bones[index]!;
        return bone.boneId === other.boneId && bone.range === other.range && bone.softness === other.softness;
      })))
    && a.boneIds.length === b.boneIds.length
    && a.boneIds.every((id, index) => id === b.boneIds[index])
    && a.inverseBinds.every((matrix, index) => sameTransform(matrix, b.inverseBinds[index]!))
    && a.warnings.length === b.warnings.length
    && a.warnings.every((warning, index) => warning === b.warnings[index])
    && a.parts.length === b.parts.length
    && a.parts.every((part, index) => {
      const other = b.parts[index]!;
      return part.fill === other.fill && part.opacity === other.opacity && (part.layer ?? 'fill') === (other.layer ?? 'fill')
        && (part.gradient === other.gradient || (!!part.gradient && !!other.gradient
          && part.gradient.id === other.gradient.id && part.gradient.x1 === other.gradient.x1 && part.gradient.y1 === other.gradient.y1
          && part.gradient.x2 === other.gradient.x2 && part.gradient.y2 === other.gradient.y2
          && sameTransform(part.gradient.transform, other.gradient.transform)
          && part.gradient.stops.length === other.gradient.stops.length
          && part.gradient.stops.every((stop, i) => {
            const next = other.gradient!.stops[i]!;
            return stop.offset === next.offset && stop.color === next.color && stop.opacity === next.opacity;
          })))
        && part.contours.length === other.contours.length
        && part.contours.every((contour, contourIndex) => {
          const otherContour = other.contours[contourIndex]!;
          return contour.length === otherContour.length && contour.every((sample, sampleIndex) => {
            const otherSample = otherContour[sampleIndex]!;
            return sample.point.x === otherSample.point.x && sample.point.y === otherSample.point.y
              && sample.influences.length === otherSample.influences.length
              && sample.influences.every((influence, influenceIndex) => {
                const otherInfluence = otherSample.influences[influenceIndex]!;
                return influence.bone === otherInfluence.bone && influence.weight === otherInfluence.weight;
              });
          });
        });
    });
}

/** An immutable artwork scene with selection-aware, bounded command history. */
export class ArtworkDocument {
  private currentScene: SvgScene;
  private selected: readonly string[] = EMPTY_SELECTION;
  private currentRig: RigState = EMPTY_RIG;
  private currentBindings: RigidBindings = EMPTY_BINDINGS;
  private currentWeightedBindings: WeightedBindings = EMPTY_WEIGHTED_BINDINGS;
  private selectedBone: RigSelection | null = null;
  private currentMode: RigMode = 'setup';
  private currentClips: readonly AnimationClip[] = EMPTY_CLIPS;
  private animationActive = false;
  private nextClipId = 1;
  private nextBoneId = 1;
  private nodeIndex = new Map<string, SceneNode>();
  private parents = new Map<string, string | null>();
  private readonly usedIds = new Set<string>();
  private nextId = 1;
  private readonly past: HistoryEntry[] = [];
  private readonly future: HistoryEntry[] = [];
  private gesture: Gesture | BoneGesture | WeightGesture | ClipGesture | null = null;
  private commitValidator: ((state: ProjectDocument) => void) | null = null;

  constructor(scene: SvgScene) {
    this.currentScene = scene;
    this.install(scene);
    for (const id of this.nodeIndex.keys()) this.usedIds.add(id);
    for (const clip of scene.clipPaths) this.usedIds.add(clip.id);
    for (const gradient of scene.linearGradients ?? []) this.usedIds.add(gradient.id);
    for (const id of this.usedIds) {
      const match = /^edit-(\d+)$/.exec(id);
      if (match && Number.isSafeInteger(Number(match[1]))) this.nextId = Math.max(this.nextId,Number(match[1])+1);
    }
  }

  /** Restore validated authoring data directly, without replaying commands or importing source SVG. */
  static fromProject(project: ProjectArtboard): ArtworkDocument {
    const { document: state, editor } = project;
    const document = new ArtworkDocument(state.scene);
    document.currentRig = Object.freeze({
      bones: Object.freeze(state.rig.bones.map(bone => Object.freeze({
        ...bone, restLocal: Object.isFrozen(bone.restLocal) ? bone.restLocal : Object.freeze([...bone.restLocal]) as Affine,
      }))),
      pose: Object.freeze(Object.fromEntries(Object.entries(state.rig.pose).map(([id, local]) => [
        id, Object.isFrozen(local) ? local : Object.freeze([...local]) as Affine,
      ]))),
    });
    document.currentBindings = new Map(state.bindings.map(binding => [binding.nodeId, binding]));
    document.currentWeightedBindings = new Map(state.weightedBindings.map(binding => [binding.nodeId, binding]));
    document.currentClips = Object.freeze(state.clips.map(freezeClip));
    document.selected = Object.freeze([...editor.selection]);
    document.selectedBone = editor.boneSelection ? Object.freeze({ ...editor.boneSelection }) : null;
    document.currentMode = editor.mode === 'setup' ? 'setup' : 'pose';
    document.animationActive = editor.mode === 'animate';
    document.nextId = state.ids.nextNode;
    document.nextBoneId = state.ids.nextBone;
    document.nextClipId = state.ids.nextClip;
    document.usedIds.clear();
    for (const id of state.ids.usedNodeIds) document.usedIds.add(id);
    return document;
  }

  /** Capture only completed authoring state; map containers stay private. Reservations list live
   * scene/clip IDs: counters already exceed every generated `edit-N`, and history is never saved. */
  projectState(): ProjectDocument {
    this.requireIdle();
    return this.captureState();
  }

  /** Every recorded command must still produce a savable project; a rejection rolls the command back. */
  setCommitValidator(validator: ((state: ProjectDocument) => void) | null): void {
    this.commitValidator = validator;
  }

  private captureState(): ProjectDocument {
    return Object.freeze({
      scene: this.scene, rig: this.rig,
      bindings: Object.freeze([...this.bindings.values()]),
      weightedBindings: Object.freeze([...this.weightedBindings.values()]),
      clips: this.clips,
      ids: Object.freeze({
        nextNode: this.nextId, nextBone: this.nextBoneId, nextClip: this.nextClipId,
        usedNodeIds: Object.freeze([...this.nodeIndex.keys(), ...this.scene.clipPaths.map(clip => clip.id),
          ...(this.scene.linearGradients ?? []).map(gradient => gradient.id)]),
      }),
    });
  }

  get scene(): SvgScene { return this.currentScene; }
  get selection(): readonly string[] { return this.selected; }
  get rig(): RigState { return this.currentRig; }
  get bindings(): RigidBindings { return this.currentBindings; }
  get weightedBindings(): WeightedBindings { return this.currentWeightedBindings; }
  get rigSelection(): RigSelection | null { return this.selectedBone; }
  get mode(): RigMode { return this.currentMode; }
  get clips(): readonly AnimationClip[] { return this.currentClips; }
  get animating(): boolean { return this.animationActive; }
  get nodes(): ReadonlyMap<string, SceneNode> { return this.nodeIndex; }
  get hasActiveGesture(): boolean { return this.gesture !== null; }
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
    this.animationActive = false;
  }

  setAnimating(active: boolean): void {
    this.requireIdle();
    this.animationActive = active;
    if (active) this.currentMode = 'pose';
  }

  /** Resize the canvas extent only: root placement, artwork, samples and rig stay untouched. */
  /** Place another imported scene into this artboard as one new top-level group with fresh IDs.
   * An empty artboard also adopts the imported canvas size. */
  placeScene(imported: SvgScene, name: string): boolean {
    this.requireIdle();
    this.requireSetup();
    const clipIds = new Map(imported.clipPaths.map(clip => [clip.id, this.freshId()]));
    const gradientIds = new Map((imported.linearGradients ?? []).map(gradient => [gradient.id, this.freshId()]));
    const paintReference = (value: string | null): string | null => {
      if (value === null) return null;
      const match = /^url\(#([^)]+)\)$/.exec(value), id = match ? gradientIds.get(match[1]!) : undefined;
      return id ? `url(#${id})` : value;
    };
    const clone = (node: SceneNode): SceneNode => {
      const id = this.freshId(), clipPath = node.clipPath === null ? null : clipIds.get(node.clipPath)!;
      const paint = { ...node.paint, fill: paintReference(node.paint.fill), stroke: paintReference(node.paint.stroke) };
      return node.kind === 'group' ? { ...node, id, paint, clipPath, children: node.children.map(clone) } : { ...node, id, paint, clipPath };
    };
    const root = this.scene.root, empty = root.children.length === 0;
    const placed = { ...clone(imported.root), name: name.trim() || 'Placed artwork',
      ...(empty ? { transform: IDENTITY } : {}) };
    const before = this.snapshot();
    this.install({
      ...this.scene,
      ...(empty ? { width: imported.width, height: imported.height, viewBox: imported.viewBox,
        preserveAspectRatio: imported.preserveAspectRatio } : {}),
      root: { ...root, ...(empty ? { transform: imported.root.transform } : {}), children: [...root.children, placed] },
      clipPaths: [...this.scene.clipPaths, ...imported.clipPaths.map(clip => ({ ...clip, id: clipIds.get(clip.id)! }))],
      linearGradients: [...(this.scene.linearGradients ?? []),
        ...(imported.linearGradients ?? []).map(gradient => ({ ...gradient, id: gradientIds.get(gradient.id)! }))],
    });
    this.selected = Object.freeze([placed.id]);
    this.selectedBone = null;
    this.record('Place SVG', before);
    return true;
  }

  resizeArtboard(width: number, height: number): boolean {
    this.requireIdle();
    if (![width, height].every(value => Number.isFinite(value) && value > 0 && value <= 1e9)) {
      throw new Error('Artboard dimensions must be positive and at most 1000000000');
    }
    if (this.scene.width === width && this.scene.height === height) return false;
    const before = this.snapshot();
    this.install({ ...this.scene, width, height, viewBox: { ...this.scene.viewBox, width, height } });
    this.record('Resize artboard', before);
    return true;
  }

  createClip(name: string): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip: AnimationClip = { id: `clip-${this.nextClipId}`, name, duration: 2, tracks: [] };
    // Reserve the counter first: the commit validator must see it exceed the new clip ID.
    this.nextClipId++;
    let changed = false;
    try { changed = this.replaceClips('Create clip', [...this.clips, clip]); }
    finally { if (!changed) this.nextClipId--; }
    return changed;
  }

  renameClip(id: string, name: string): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(id);
    return this.replaceClip('Rename clip', { ...clip, name });
  }

  deleteClip(id: string): boolean {
    this.requireIdle();
    this.requireAnimating();
    this.clip(id);
    return this.replaceClips('Delete clip', this.clips.filter(clip => clip.id !== id));
  }

  setClipDuration(id: string, duration: number): boolean {
    this.requireIdle();
    this.requireAnimating();
    return this.replaceClip('Change clip duration', { ...this.clip(id), duration });
  }

  addClipEvent(id: string, event: ClipEvent): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(id);
    const events = [...clip.events ?? [], { time: event.time, name: event.name.trim() }].sort((a, b) => a.time - b.time);
    return this.replaceClip('Add clip event', { ...clip, events });
  }

  removeClipEvent(id: string, index: number): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(id);
    if (!clip.events?.[index]) return false;
    return this.replaceClip('Remove clip event', { ...clip, events: clip.events.filter((_, i) => i !== index) });
  }

  insertKey(
    clipId: string, target: 'bone' | 'artwork', id: string, property: keyof ArtworkValues,
    time: number, value: number, easing: Easing = 'linear',
  ): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(clipId);
    this.requireKeyTarget(target, id, property);
    const tracks = [...clip.tracks];
    const index = tracks.findIndex(track => track.target === target && track.id === id && track.property === property);
    const key: Keyframe = { time, value, easing };
    if (index < 0) {
      if (target === 'bone') {
        if (property === 'opacity') throw new Error('Bones do not have animation opacity');
        tracks.push({ target, id, property, keys: [key] });
      } else {
        tracks.push({ target, id, property, keys: [key] });
      }
    } else {
      const track = tracks[index]!;
      tracks[index] = { ...track, keys: [...track.keys.filter(candidate => candidate.time !== time), key]
        .sort((a, b) => a.time - b.time) };
    }
    return this.replaceClip('Insert key', { ...clip, tracks });
  }

  updateKeys(
    clipId: string, keys: readonly KeyReference[],
    change: { time?: number; value?: number; easing?: Easing }, duplicate = false,
  ): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(clipId);
    const selected = referencedKeys(clip, keys);
    if (!selected.size) return false;
    let first = Infinity;
    for (const [index, times] of selected) {
      const track = clip.tracks[index]!;
      this.requireKeyTarget(track.target, track.id, track.property);
      for (const time of times) first = Math.min(first, time);
    }
    const offset = change.time === undefined ? 0 : change.time - first;
    if (duplicate && offset === 0) throw new Error('Duplicating keys requires a different time');
    const tracks = clip.tracks.map((track, index): Track => {
      const times = selected.get(index);
      if (!times) return track;
      const edited: Keyframe[] = [];
      for (const key of track.keys) {
        if (!times.has(key.time)) { edited.push(key); continue; }
        if (duplicate) edited.push(key);
        edited.push({
          time: offset === 0 ? key.time : key.time + offset,
          value: change.value ?? key.value,
          easing: change.easing ?? key.easing ?? 'linear',
        });
      }
      edited.sort((a, b) => a.time - b.time);
      return { ...track, keys: edited };
    });
    return this.replaceClip(duplicate ? 'Duplicate keys' : 'Edit keys', { ...clip, tracks });
  }

  deleteKeys(clipId: string, keys: readonly KeyReference[]): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(clipId);
    const selected = referencedKeys(clip, keys);
    if (!selected.size) return false;
    for (const index of selected.keys()) {
      const track = clip.tracks[index]!;
      this.requireKeyTarget(track.target, track.id, track.property);
    }
    const tracks = clip.tracks.flatMap((track, index): Track[] => {
      const times = selected.get(index);
      if (!times) return [track];
      const remaining = track.keys.filter(key => !times.has(key.time));
      return remaining.length ? [{ ...track, keys: remaining }] : [];
    });
    return this.replaceClip('Delete keys', { ...clip, tracks });
  }

  /** Clip previews share the document transaction boundary, never the transient rig Pose. */
  beginClipGesture(clipId: string, label: string): void {
    this.requireIdle();
    this.requireAnimating();
    this.clip(clipId);
    this.gesture = { kind: 'clip', label, before: this.snapshot(), clipId };
  }

  previewClip(clip: AnimationClip): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'clip' || gesture.clipId !== clip.id) throw new Error('No matching clip gesture is active');
    const original = gesture.before.clips.find(candidate => candidate.id === clip.id)!;
    if (clip.duration !== original.duration || clip.name !== original.name || !sameClipEvents(clip.events, original.events)) {
      throw new Error('Key gestures cannot change clip settings');
    }
    for (const track of clip.tracks) {
      const before = original.tracks.find(candidate => candidate.target === track.target && candidate.id === track.id && candidate.property === track.property);
      if (!before || before.keys.length !== track.keys.length || track.keys.some((key, index) => {
        const old = before.keys[index]!;
        return old.time !== key.time || old.value !== key.value || !sameEasing(old.easing, key.easing);
      })) this.requireKeyTarget(track.target, track.id, track.property);
    }
    for (const track of original.tracks) {
      if (!clip.tracks.some(candidate => candidate.target === track.target && candidate.id === track.id && candidate.property === track.property)) {
        this.requireKeyTarget(track.target, track.id, track.property);
      }
    }
    compileAnimation({ artboardId: this.scene.root.id, defaults: animationDefaults(this.scene, this.rig), clips: [clip] });
    this.currentClips = sameClip(original, clip) ? gesture.before.clips
      : Object.freeze(gesture.before.clips.map(candidate => candidate.id === clip.id ? freezeClip(clip) : candidate));
  }

  setClipKeys(clip: AnimationClip, label = 'Set animation keys'): boolean {
    this.beginClipGesture(clip.id, label);
    try { this.previewClip(clip); return this.commitGesture(); }
    catch (error) { this.cancelGesture(); throw error; }
  }
  /** Append a validated guide and its rigid attachments as one all-domain command. */
  importRigGuide(source: string): RigGuideReport {
    this.requireIdle();
    this.requireSetup();
    const guide = readRigGuide(source, this.scene);
    for (const bone of guide.bones) if (bone.nodeId !== null) {
      if (this.bindings.has(bone.nodeId) || this.weightedBindings.has(bone.nodeId)) {
        throw new Error(`Guide target already has a binding: ${this.node(bone.nodeId).name}. Detach it before importing; existing bindings were preserved.`);
      }
      this.requireEditable([this.node(bone.nodeId)], true);
    }
    const bones = [...this.rig.bones], pose = { ...this.rig.pose };
    const imported = new Map<string, { id: string; world: Affine }>();
    let next = this.nextBoneId;
    const existing = new Set(bones.map(bone => bone.id));
    const bindings = new Map(this.bindings);
    const artwork = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    let rigidTargets = 0;
    for (const bone of guide.bones) {
      let id: string;
      do { id = `bone-${next++}`; } while (existing.has(id));
      existing.add(id);
      const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y;
      const length = Math.hypot(dx, dy), c = dx / length, s = dy / length;
      const world: Affine = [c, s, -s, c, bone.start.x, bone.start.y];
      const parent = bone.parent === null ? null : imported.get(bone.parent)!;
      const restLocal = Object.freeze(parent ? multiply(inverse(parent.world), world) : world);
      bones.push(Object.freeze({ id, name: bone.name, parentId: parent?.id ?? null, length, restLocal }));
      pose[id] = restLocal;
      imported.set(bone.name, { id, world });
      if (bone.nodeId !== null) {
        bindings.set(bone.nodeId, Object.freeze({ nodeId: bone.nodeId, boneId: id,
          inverseBind: Object.freeze(inverse(world)), bindWorld: Object.freeze(artwork.world(bone.nodeId)) }));
        rigidTargets++;
      }
    }
    const rig = Object.freeze({ bones: Object.freeze(bones), pose: Object.freeze(pose) });
    evaluateRig(rig, 'setup'); evaluateRig(rig, 'pose');
    evaluateRigid(this.scene, rig, bindings, 'setup');
    const before = this.snapshot(), previousNext = this.nextBoneId;
    this.currentRig = rig;
    this.currentBindings = bindings;
    this.nextBoneId = next;
    try { this.record('Import rig guide', before); }
    catch (error) { this.nextBoneId = previousNext; throw error; }
    return Object.freeze({ bones: guide.bones.length, rigidTargets,
      skeletonOnly: guide.bones.length - rigidTargets, notes: guide.notes });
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

  /** Explicit bone influence (null = automatic) immediately reweights bound artwork, keeping hand corrections. */
  setBoneInfluence(id: string, influence: BoneInfluence | null): boolean {
    this.requireIdle();
    this.requireSetup();
    const rig = setRigInfluence(this.rig, id, influence);
    if (rig === this.rig) return false;
    const before = this.snapshot();
    const weighted = new Map<string, WeightedBinding>();
    for (const [nodeId, binding] of this.weightedBindings) {
      weighted.set(nodeId, automaticWeightedBinding(binding, rig, automaticWeightSettings(rig, binding.spacing,
        binding.automatic?.preset ?? 'balanced', binding, binding.automatic?.blend)));
    }
    this.currentRig = rig;
    this.currentWeightedBindings = weighted;
    this.record('Set bone influence', before);
    return true;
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
    this.requireNotAnimating();
    return this.replaceRig(this.mode === 'setup' ? 'Transform bone' : 'Pose bone', setRigLocal(this.rig, id, local, this.mode));
  }

  resetPose(): boolean {
    this.requireIdle();
    this.requireNotAnimating();
    return this.replaceRig('Reset pose', resetRigPose(this.rig));
  }

  beginBoneGesture(id: string, label: string): void {
    this.requireIdle();
    this.requireNotAnimating();
    rigLocal(this.rig, id, this.mode);
    this.gesture = { kind: 'bone', label, before: this.snapshot(), id, mode: this.mode };
  }

  previewBone(edit: BoneEdit): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'bone') throw new Error('No bone gesture is active');
    const rig = editRigBone(gesture.before.rig, gesture.id, gesture.mode, edit);
    const compensated = rebindRigidRest(gesture.before.scene, gesture.before.rig, rig, gesture.before.bindings);
    const weighted = rebindWeightedRest(gesture.before.rig, rig, gesture.before.weightedBindings);
    if (compensated.scene !== this.scene) this.install(compensated.scene);
    this.currentRig = rig;
    this.currentBindings = compensated.bindings;
    this.currentWeightedBindings = weighted;
  }

  bindRigid(boneId: string): boolean {
    this.requireIdle();
    this.requireSetup();
    const bone = evaluateRig(this.rig, 'setup').find(candidate => candidate.id === boneId);
    if (!bone) throw new Error(`Unknown bone: ${boneId}`);
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    let bindings: Map<string, RigidBinding> | undefined;
    let weighted: Map<string, WeightedBinding> | undefined;
    for (const node of roots) {
      if (this.bindings.get(node.id)?.boneId === boneId) continue;
      bindings ??= new Map(this.bindings);
      bindings.set(node.id, Object.freeze({
        nodeId: node.id, boneId, inverseBind: Object.freeze(inverse(bone.world)),
        bindWorld: Object.freeze(evaluation.world(node.id)),
      }));
      if (this.weightedBindings.has(node.id)) {
        weighted ??= new Map(this.weightedBindings);
        weighted.delete(node.id);
      }
    }
    return bindings ? this.replace('Bind rigidly', new Map(), this.selected, bindings, weighted ?? this.weightedBindings) : false;
  }

  unbindRigid(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    const bindings = new Map(this.bindings);
    const replacements = new Map<string, readonly SceneNode[]>();
    for (const node of roots) {
      if (!bindings.delete(node.id)) continue;
      const transform = evaluation.local(node.id);
      replacements.set(node.id, [sameTransform(transform, node.transform) ? node : { ...node, transform }]);
    }
    if (bindings.size === this.bindings.size) return false;
    return this.replace('Detach rigid binding', replacements, this.selected, bindings);
  }

  bindWeighted(spacing: number): boolean {
    this.requireIdle();
    this.requireSetup();
    if (!Number.isFinite(spacing) || spacing < MIN_WEIGHTED_SPACING || spacing > MAX_WEIGHTED_SPACING) {
      throw new Error(`Sample spacing must be between ${MIN_WEIGHTED_SPACING} and ${MAX_WEIGHTED_SPACING}`);
    }
    const paths = this.selectedPaths();
    if (!paths.length) return false;
    if (!this.rig.bones.length) throw new Error('Create a bone before binding artwork');
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    const replacements = new Map<string, readonly SceneNode[]>();
    let bindings: Map<string, RigidBinding> | undefined;
    let weighted: Map<string, WeightedBinding> | undefined;
    for (const node of paths) {
      const binding = createWeightedBinding(node, evaluation.world(node.id), this.rig, spacing, this.scene);
      const previous = this.weightedBindings.get(node.id);
      if (!previous || !sameWeightedBinding(previous, binding)) {
        weighted ??= new Map(this.weightedBindings);
        weighted.set(node.id, binding);
      }
      if (this.bindings.has(node.id)) {
        bindings ??= new Map(this.bindings);
        bindings.delete(node.id);
        const transform = evaluation.local(node.id);
        if (!sameTransform(transform, node.transform)) replacements.set(node.id, [{ ...node, transform }]);
      }
    }
    return this.replace('Bind with automatic weights', replacements, this.selected, bindings ?? this.bindings, weighted ?? this.weightedBindings);
  }

  /** Produce a view-only candidate; existing binding topology and manual weights remain intact. */
  automaticWeightSource(nodeId: string, spacing = 4): WeightedBinding {
    this.requireIdle();
    this.requireSetup();
    const node = this.node(nodeId);
    this.requireEditable([node], false);
    if (node.kind !== 'path') throw new Error('Automatic weighting requires a path');
    if (this.ancestorFlag(nodeId, ancestor => ancestor.clipPath !== null)) throw new Error('Cannot deform clipped artwork');
    const existing = this.weightedBindings.get(nodeId);
    if (existing) return existing;
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    return createWeightedBinding(node, evaluation.world(nodeId), this.rig, spacing, this.scene);
  }

  applyAutomaticWeights(nodeId: string, settings: AutomaticWeightSettings, spacing = 4, keepManual = true): boolean {
    const source = this.automaticWeightSource(nodeId, spacing);
    const candidate = automaticWeightedBinding(source, this.rig, settings, keepManual);
    const existing = this.weightedBindings.get(nodeId);
    if (existing && sameWeightedBinding(existing, candidate)) return false;
    const weighted = new Map(this.weightedBindings);
    weighted.set(nodeId, candidate);
    const bindings = new Map(this.bindings);
    const replacements = new Map<string, readonly SceneNode[]>();
    if (bindings.delete(nodeId)) {
      const node = this.node(nodeId);
      const transform = evaluateRigid(this.scene, this.rig, this.bindings, 'setup').local(nodeId);
      if (!sameTransform(transform, node.transform)) replacements.set(nodeId, [{ ...node, transform }]);
    }
    return this.replace('Apply automatic weights', replacements, this.selected, bindings, weighted);
  }

  unbindWeighted(): boolean {
    this.requireIdle();
    this.requireSetup();
    const paths = this.selectedPaths();
    if (!paths.length) return false;
    let weighted: Map<string, WeightedBinding> | undefined;
    for (const node of paths) {
      if (!this.weightedBindings.has(node.id)) continue;
      weighted ??= new Map(this.weightedBindings);
      weighted.delete(node.id);
    }
    return weighted ? this.replace('Detach weighted binding', new Map(), this.selected, this.bindings, weighted) : false;
  }

  setVertexWeight(nodeId: string, boneId: string, vertices: readonly WeightVertex[], weight: number): boolean {
    this.requireIdle();
    const binding = this.weightTarget(nodeId, boneId);
    const changed = setWeightedVertexWeight(binding, this.rig, boneId, vertices, weight);
    if (changed === binding) return false;
    const before = this.snapshot();
    const weighted = new Map(this.weightedBindings);
    weighted.set(nodeId, changed);
    this.currentWeightedBindings = weighted;
    this.record('Set vertex weight', before);
    return true;
  }

  beginWeightGesture(nodeId: string, boneId: string, label: string): void {
    this.requireIdle();
    this.weightTarget(nodeId, boneId);
    this.gesture = { kind: 'weight', label, before: this.snapshot(), nodeId, boneId };
  }

  previewWeightStroke(points: readonly Point[], brush: WeightBrush): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'weight') throw new Error('No weight gesture is active');
    const binding = gesture.before.weightedBindings.get(gesture.nodeId)!;
    const changed = applyWeightStroke(binding, gesture.before.rig, gesture.boneId, points, brush);
    if (changed === binding) {
      this.currentWeightedBindings = gesture.before.weightedBindings;
    } else {
      const weighted = new Map(gesture.before.weightedBindings);
      weighted.set(gesture.nodeId, changed);
      this.currentWeightedBindings = weighted;
    }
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

  /** Renaming changes no geometry, so locked descendants do not protect it (unlike transforms). */
  canRename(id: string): boolean {
    try {
      this.requireEditable([this.node(id)], false);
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
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    const targets = roots.map(node => {
      const parent = this.parents.get(node.id);
      const parentWorld = parent == null ? IDENTITY : evaluation.world(parent);
      const parentInverse = inverse(parentWorld);
      validateTransform(node.transform);
      return { node, parentInverse, world: evaluation.world(node.id) };
    });
    const ancestors = this.ancestorsOf(roots.map(node => node.id));
    const baselineNodes = new Map<string, SceneNode>();
    for (const id of ancestors) baselineNodes.set(id, this.node(id));
    for (const node of roots) baselineNodes.set(node.id, node);
    const rootIds = new Set(roots.map(node => node.id));
    const boundWorlds = new Map<string, Affine>();
    for (const id of this.bindings.keys()) {
      let ancestor: string | null | undefined = id;
      while (ancestor != null && !rootIds.has(ancestor)) ancestor = this.parents.get(ancestor);
      if (ancestor != null) boundWorlds.set(id, evaluation.world(id));
    }
    const weightedIds: string[] = [];
    for (const id of this.weightedBindings.keys()) {
      let ancestor: string | null | undefined = id;
      while (ancestor != null && !rootIds.has(ancestor)) ancestor = this.parents.get(ancestor);
      if (ancestor != null) weightedIds.push(id);
    }
    this.gesture = { kind: 'artwork', label, before: this.snapshot(), targets, ancestors, baselineNodes, boundWorlds, weightedIds };
  }

  previewTransform(delta: Affine): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'artwork') throw new Error('No artwork gesture is active');
    validateTransform(delta);
    const replacements = new Map<string, readonly SceneNode[]>();
    for (const target of gesture.targets) {
      const transform = sameTransform(delta, IDENTITY) ? target.node.transform : multiply(
        multiply(target.parentInverse, delta), target.world,
      );
      validateTransform(transform);
      const node = sameTransform(transform, target.node.transform) ? target.node : { ...target.node, transform };
      replacements.set(node.id, [node]);
    }
    const updates = new Map<string, SceneNode>();
    const scene = this.rewrite(gesture.before.scene, replacements, gesture.ancestors, updates);
    let bindings = gesture.before.bindings;
    if (!sameTransform(delta, IDENTITY) && gesture.boundWorlds.size) {
      const changed = new Map(bindings);
      for (const [id, world] of gesture.boundWorlds) {
        const binding = bindings.get(id)!;
        changed.set(id, Object.freeze({ ...binding, bindWorld: Object.freeze(multiply(delta, world)) }));
      }
      bindings = changed;
    }
    let weighted = gesture.before.weightedBindings;
    if (!sameTransform(delta, IDENTITY) && gesture.weightedIds.length) {
      const changed = new Map(weighted);
      for (const id of gesture.weightedIds) changed.set(id, transformWeighted(weighted.get(id)!, delta));
      weighted = changed;
    }
    evaluateRigid(scene, gesture.before.rig, bindings, 'setup');
    // Only affected paths are replaced; geometry, clips and untouched subtrees stay shared.
    for (const [id, node] of gesture.baselineNodes) this.nodeIndex.set(id, node);
    for (const [id, node] of updates) this.nodeIndex.set(id, node);
    this.currentScene = scene;
    this.currentBindings = bindings;
    this.currentWeightedBindings = weighted;
  }

  commitGesture(): boolean {
    const gesture = this.gesture;
    if (!gesture) throw new Error('No artwork gesture is active');
    this.gesture = null;
    if (this.scene === gesture.before.scene && this.rig === gesture.before.rig
      && this.bindings === gesture.before.bindings && this.weightedBindings === gesture.before.weightedBindings
      && this.clips === gesture.before.clips) return false;
    this.record(gesture.label, gesture.before);
    return true;
  }

  cancelGesture(): void {
    const gesture = this.gesture;
    if (!gesture) return;
    this.restore(gesture.before);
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
    const bindings = new Map(this.bindings);
    const weighted = new Map(this.weightedBindings);
    const clone = (node: SceneNode): SceneNode => {
      const id = this.freshId();
      const binding = this.bindings.get(node.id);
      if (binding) bindings.set(id, Object.freeze({ ...binding, nodeId: id }));
      const weightedBinding = this.weightedBindings.get(node.id);
      if (weightedBinding) weighted.set(id, Object.freeze({ ...weightedBinding, nodeId: id }));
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
    return this.replace('Duplicate artwork', replacements, selection, bindings, weighted);
  }

  remove(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const bindings = new Map(this.bindings);
    const weighted = new Map(this.weightedBindings);
    const removeBindings = (node: SceneNode): void => {
      bindings.delete(node.id);
      weighted.delete(node.id);
      if (node.kind === 'group') for (const child of node.children) removeBindings(child);
    };
    for (const node of roots) removeBindings(node);
    return this.replace('Delete artwork', new Map(roots.map(node => [node.id, []])), EMPTY_SELECTION, bindings, weighted);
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
    const bindings = new Map(this.bindings);
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    for (const node of roots) {
      if (node.kind !== 'group') throw new Error('Ungroup requires selected groups');
      if (node.opacity !== 1 || node.clipPath !== null) {
        throw new Error('Cannot ungroup artwork with group opacity or a clip without changing compositing');
      }
      const parent = this.parents.get(node.id);
      const parentInverse = inverse(parent == null ? IDENTITY : evaluation.world(parent));
      const groupLocal = evaluation.local(node.id);
      const binding = bindings.get(node.id);
      bindings.delete(node.id);
      const children = node.children.map(child => {
        const transform = bindings.has(child.id)
          ? multiply(parentInverse, evaluation.world(child.id))
          : multiply(groupLocal, child.transform);
        if (binding && !bindings.has(child.id) && !this.weightedBindings.has(child.id)) {
          bindings.set(child.id, Object.freeze({
            ...binding, nodeId: child.id, bindWorld: Object.freeze(multiply(binding.bindWorld, child.transform)),
          }));
        }
        validateTransform(transform);
        selection.push(child.id);
        return sameTransform(transform, child.transform) ? child : { ...child, transform };
      });
      replacements.set(node.id, children);
    }
    return this.replace('Ungroup artwork', replacements, selection, bindings);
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

  private requireAnimating(): void {
    if (!this.animating) throw new Error('Clip editing requires Animate mode');
  }

  private requireNotAnimating(): void {
    if (this.animating) throw new Error('Use timeline keys to edit animation, not the transient Pose');
  }

  private clip(id: string): AnimationClip {
    const clip = this.clips.find(candidate => candidate.id === id);
    if (!clip) throw new Error(`Unknown animation clip: ${id}`);
    return clip;
  }

  private requireKeyTarget(target: 'bone' | 'artwork', id: string, property: keyof ArtworkValues): void {
    if (target === 'bone') {
      rigLocal(this.rig, id, 'setup');
      if (property === 'opacity') throw new Error('Bones do not have animation opacity');
      return;
    }
    if (target !== 'artwork') throw new Error('Unknown animation target type');
    const node = this.node(id);
    if (id === this.scene.root.id) throw new Error('The artwork root is context, not editable');
    if (this.isHidden(id)) throw new Error(`Artwork layer is hidden: ${node.name}`);
    if (this.isLocked(id)) throw new Error(`Artwork layer is locked: ${node.name}`);
    const checkDescendants = (candidate: SceneNode): void => {
      if (candidate.locked) throw new Error(`Artwork layer is locked: ${candidate.name}`);
      if (candidate.kind === 'group') for (const child of candidate.children) checkDescendants(child);
    };
    if (property !== 'opacity' && node.kind === 'group') checkDescendants(node);
  }

  private replaceClip(label: string, clip: AnimationClip): boolean {
    return this.replaceClips(label, this.clips.map(candidate => candidate.id === clip.id ? clip : candidate));
  }

  private replaceClips(label: string, clips: readonly AnimationClip[]): boolean {
    compileAnimation({ artboardId: this.scene.root.id, defaults: animationDefaults(this.scene, this.rig), clips });
    if (clips.length === this.clips.length && clips.every((clip, index) => sameClip(clip, this.clips[index]!))) return false;
    const before = this.snapshot();
    this.currentClips = Object.freeze(clips.map(clip => freezeClip(clip)));
    this.record(label, before);
    return true;
  }

  private pruneClips(): void {
    if (!this.clips.length) return;
    const bones = new Set(this.rig.bones.map(bone => bone.id));
    let changed = false;
    const clips = this.clips.map(clip => {
      const tracks = clip.tracks.filter(track => track.target === 'bone' ? bones.has(track.id) : this.nodeIndex.has(track.id));
      if (tracks.length === clip.tracks.length) return clip;
      changed = true;
      return Object.freeze({ ...clip, tracks: Object.freeze(tracks) });
    });
    if (changed) this.currentClips = Object.freeze(clips);
  }

  private weightTarget(nodeId: string, boneId: string): WeightedBinding {
    this.requireSetup();
    rigLocal(this.rig, boneId, 'setup');
    const node = this.node(nodeId);
    this.requireEditable([node], false);
    if (node.kind !== 'path') throw new Error('Weight editing requires a path');
    if (this.ancestorFlag(nodeId, ancestor => ancestor.clipPath !== null)) {
      throw new Error(`Cannot deform clipped artwork: ${node.name}`);
    }
    const binding = this.weightedBindings.get(nodeId);
    if (!binding) throw new Error(`Artwork has no weighted binding: ${node.name}`);
    return binding;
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

  private selectedPaths(): PathNode[] {
    const roots = this.selectedRoots();
    this.requireEditable(roots, true);
    const paths: PathNode[] = [];
    const visit = (node: SceneNode): void => {
      if (node.kind === 'group') for (const child of node.children) visit(child);
      else paths.push(node);
    };
    for (const node of roots) visit(node);
    this.requireEditable(paths, false);
    for (const node of paths) {
      if (this.ancestorFlag(node.id, ancestor => ancestor.clipPath !== null)) {
        throw new Error(`Cannot deform clipped artwork: ${node.name}`);
      }
    }
    return paths;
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
    return { scene: this.scene, selection: this.selected, rig: this.rig, bindings: this.bindings,
      weightedBindings: this.weightedBindings, rigSelection: this.selectedBone, clips: this.clips };
  }

  private restore(snapshot: Snapshot): void {
    if (snapshot.scene !== this.scene) this.install(snapshot.scene);
    this.selected = snapshot.selection;
    this.currentRig = snapshot.rig;
    this.currentBindings = snapshot.bindings;
    this.currentWeightedBindings = snapshot.weightedBindings;
    this.selectedBone = snapshot.rigSelection;
    this.currentClips = snapshot.clips;
  }

  private replaceRig(label: string, rig: RigState, selection = this.selectedBone): boolean {
    if (rig === this.rig) return false;
    const before = this.snapshot();
    const compensated = rebindRigidRest(this.scene, this.rig, rig, this.bindings);
    const weighted = rebindWeightedRest(this.rig, rig, this.weightedBindings);
    if (compensated.scene !== this.scene) this.install(compensated.scene);
    this.currentBindings = compensated.bindings;
    this.currentWeightedBindings = weighted;
    this.currentRig = rig;
    this.pruneClips();
    this.selectedBone = selection ? Object.freeze({ ...selection }) : null;
    if (selection) this.selected = EMPTY_SELECTION;
    this.record(label, before);
    return true;
  }

  private record(label: string, before: Snapshot): void {
    if (this.commitValidator) {
      try { this.commitValidator(this.captureState()); }
      catch (error) {
        this.restore(before);
        throw error;
      }
    }
    this.past.push({ label, before, after: this.snapshot() });
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future.length = 0;
  }

  private replace(
    label: string, replacements: ReadonlyMap<string, readonly SceneNode[]>,
    selection = this.selected, bindings = this.bindings, weighted = this.weightedBindings,
  ): boolean {
    if (!replacements.size && bindings === this.bindings && weighted === this.weightedBindings) return false;
    const before = this.snapshot();
    const ancestors = this.ancestorsOf([...replacements.keys()]);
    const scene = this.rewrite(this.scene, replacements, ancestors);
    if (scene === this.scene && bindings === this.bindings && weighted === this.weightedBindings) return false;
    evaluateRigid(scene, this.rig, bindings, 'setup');
    this.install(scene);
    this.currentBindings = bindings;
    this.currentWeightedBindings = weighted;
    this.selected = Object.freeze([...selection]);
    this.pruneClips();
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
