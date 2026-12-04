import assert from 'node:assert/strict';
import { test } from 'node:test';
import { animationDefaults, decomposeTransform } from '../src/animation/authoring.ts';
import type { KeyReference } from '../src/animation/authoring.ts';
import { compileAnimation } from '../src/animation/clips.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { IDENTITY, multiply, transform } from '../src/math/affine.ts';
import type { Affine } from '../src/math/affine.ts';
import type { GroupNode, PaintStyle, PathNode, SceneNode, SvgScene } from '../src/scene/types.ts';
import { captureTransformKeys, stageArtworkKeys, stageBoneKeys } from '../src/animation/stage-authoring.ts';
import { evaluateAnimationPreview } from '../src/animation/preview.ts';
import { evaluateRig } from '../src/rig/authoring.ts';

const PAINT: PaintStyle = Object.freeze({
  fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: Object.freeze([]), dashOffset: 0,
});
function leaf(id: string, overrides: Partial<PathNode> = {}): PathNode {
  return Object.freeze({
    id, sourceId: null, name: id, kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
    commands: Object.freeze([{ type: 'M' as const, x: 0, y: 0 }]), ...overrides,
  });
}
function group(id: string, children: readonly SceneNode[], overrides: Partial<GroupNode> = {}): GroupNode {
  return Object.freeze({
    id, sourceId: null, name: id, kind: 'group', children: Object.freeze([...children]), transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null, ...overrides,
  });
}
function scene(children: readonly SceneNode[] = [leaf('a'), leaf('b')]): SvgScene {
  return Object.freeze({
    width: 100, height: 100, viewBox: Object.freeze({ minX: 0, minY: 0, width: 100, height: 100 }),
    preserveAspectRatio: 'none', root: group('root', children), title: '', description: '', clipPaths: Object.freeze([]),
  });
}
function document(source = scene()): ArtworkDocument {
  const doc = new ArtworkDocument(source);
  doc.createBone(null, { x: 10, y: 20 }, { x: 30, y: 20 });
  doc.setAnimating(true);
  doc.createClip('Walk');
  return doc;
}
function nearMatrix(actual: Affine, expected: Affine): void {
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-9, `${index}: ${value} != ${expected[index]}`));
}

test('Animate is view state, forces Pose, and prevents direct posing and active-gesture edits', () => {
  const doc = new ArtworkDocument(scene());
  assert.deepEqual(doc.clips, []);
  assert.equal(Object.isFrozen(doc.clips), true);
  assert.throws(() => doc.createClip('Walk'), /Animate/);
  doc.createBone(null, { x: 0, y: 0 }, { x: 10, y: 0 });
  doc.setMode('pose');
  doc.beginBoneGesture('bone-1', 'Pose');
  assert.throws(() => doc.setAnimating(true), /gesture/);
  doc.cancelGesture();
  doc.setAnimating(true);
  assert.equal(doc.mode, 'pose');
  assert.equal(doc.animating, true);
  assert.throws(() => doc.setBoneLocal('bone-1', IDENTITY), /timeline/);
  assert.throws(() => doc.resetPose(), /timeline/);
  assert.throws(() => doc.beginBoneGesture('bone-1', 'Pose'), /timeline/);
  const history = doc.undoLabel;
  doc.setAnimating(false);
  assert.equal(doc.mode, 'pose');
  assert.equal(doc.undoLabel, history);
  doc.setAnimating(true);
  doc.setMode('pose');
  assert.equal(doc.animating, false);
  assert.throws(() => doc.createClip('Walk'), /Animate/);
  doc.setMode('setup');
  doc.select(['a']);
  doc.beginGesture('Move');
  assert.throws(() => doc.createClip('Walk'), /gesture/);
  doc.cancelGesture();
});

test('clip commands share undo, restore immutable snapshots and never reuse IDs on branches', () => {
  const doc = document();
  const initial = doc.clips;
  assert.equal(initial[0]!.id, 'clip-1');
  assert.equal(initial[0]!.duration, 2);
  assert.equal(doc.renameClip('clip-1', 'Run'), true);
  assert.equal(doc.setClipDuration('clip-1', 3), true);
  assert.equal(doc.undo(), true);
  assert.equal(doc.clips[0]!.duration, 2);
  assert.equal(doc.undo(), true);
  assert.equal(doc.clips, initial);
  assert.equal(doc.redo(), true);
  assert.equal(doc.clips[0]!.name, 'Run');
  assert.equal(doc.deleteClip('clip-1'), true);
  assert.equal(doc.clips.length, 0);
  doc.undo();
  assert.equal(doc.clips[0]!.name, 'Run');
  doc.undo();
  doc.undo();
  assert.equal(doc.clips.length, 0);
  doc.createClip('New branch');
  assert.equal(doc.clips[0]!.id, 'clip-2');
  assert.equal(doc.canRedo, false);
  const imported = new ArtworkDocument(scene());
  assert.equal(imported.clips.length, 0);
  imported.setAnimating(true);
  imported.createClip('Fresh');
  assert.equal(imported.clips[0]!.id, 'clip-1');
});

test('no-op and invalid clip commands preserve redo and reject invalid names and durations atomically', () => {
  const doc = document();
  doc.renameClip('clip-1', 'Run');
  doc.undo();
  const before = doc.clips;
  assert.equal(doc.renameClip('clip-1', 'Walk'), false);
  assert.equal(doc.setClipDuration('clip-1', 2), false);
  for (const action of [
    () => doc.createClip(''), () => doc.createClip('Walk'), () => doc.renameClip('clip-1', '   '),
    () => doc.renameClip('absent', 'Run'), () => doc.deleteClip('absent'),
    () => doc.setClipDuration('clip-1', 0), () => doc.setClipDuration('clip-1', Infinity),
  ]) {
    assert.throws(action);
    assert.equal(doc.clips, before);
    assert.equal(doc.canRedo, true);
  }
  doc.redo();
  assert.equal(doc.clips[0]!.name, 'Run');
  doc.createClip('Other');
  assert.throws(() => doc.renameClip('clip-1', 'Other'), /unique/);
});

test('numeric keys replace in place, freeze caller easing, and retain redo for identical insertion', () => {
  const doc = document();
  const easing = { kind: 'cubic' as const, x1: 0.25, y1: 0, x2: 0.75, y2: 1 };
  assert.equal(doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 0, easing), true);
  const stored = doc.clips;
  easing.x1 = 0.5;
  const key = stored[0]!.tracks[0]!.keys[0]!;
  assert.ok(key.easing && typeof key.easing === 'object');
  assert.equal(key.easing.x1, 0.25);
  for (const item of [stored, stored[0]!, stored[0]!.tracks, stored[0]!.tracks[0]!, stored[0]!.tracks[0]!.keys, key, key.easing]) {
    assert.equal(Object.isFrozen(item), true);
  }
  assert.throws(() => Object.assign(key, { value: 8 }), TypeError);
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 2, 'stepped');
  assert.equal(doc.clips[0]!.tracks[0]!.keys.length, 1);
  assert.equal(doc.clips[0]!.tracks[0]!.keys[0]!.value, 2);
  assert.equal(doc.clips[0]!.tracks[0]!.keys[0]!.easing, 'stepped');
  doc.undo();
  assert.equal(doc.clips, stored);
  assert.equal(doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 0,
    { kind: 'cubic', x1: 0.25, y1: 0, x2: 0.75, y2: 1 }), false);
  assert.equal(doc.canRedo, true);
  doc.redo();
  assert.equal(key.value, 0);
});

test('all key properties validate through the evaluator with no partial changes or redo loss', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 1, 0.4);
  doc.undo();
  const before = doc.clips;
  for (const action of [
    () => doc.insertKey('clip-1', 'artwork', 'missing', 'x', 0, 1),
    () => doc.insertKey('clip-1', 'bone', 'missing', 'x', 0, 1),
    () => doc.insertKey('clip-1', 'bone', 'bone-1', 'opacity', 0, 1),
    () => doc.insertKey('clip-1', 'artwork', 'root', 'x', 0, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', -1, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 3, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', NaN, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, Infinity),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, 1.1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, -0.1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 1, { kind: 'cubic', x1: 2, y1: 0, x2: 1, y2: 1 }),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 1, { kind: 'cubic', x1: 0, y1: NaN, x2: 1, y2: 1 }),
  ]) {
    assert.throws(action);
    assert.equal(doc.clips, before);
    assert.equal(doc.canRedo, true);
  }
  doc.redo();
  assert.throws(() => doc.setClipDuration('clip-1', 0.5), /Key times/);
  assert.equal(doc.setClipDuration('clip-1', 1), true);
  for (const property of ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const) {
    doc.insertKey('clip-1', 'bone', 'bone-1', property, 0, 2);
    doc.insertKey('clip-1', 'artwork', 'b', property, 0, 3);
  }
  assert.equal(doc.clips[0]!.tracks.length, 11);
});

test('multi-key moves preserve relative offsets across tracks and reject collisions atomically', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 0);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0.5, 5);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 1.5, 15);
  doc.insertKey('clip-1', 'artwork', 'b', 'y', 0.25, 2);
  const keys: readonly KeyReference[] = Object.freeze([
    Object.freeze({ track: 1, time: 0.25 }), Object.freeze({ track: 0, time: 0 }), Object.freeze({ track: 0, time: 0.5 }),
  ]);
  const before = doc.clips;
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: 1 }), /Key times/);
  assert.equal(doc.clips, before);
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: -0.1 }), /Key times/);
  assert.equal(doc.updateKeys('clip-1', keys, { time: 0.25 }), true);
  assert.deepEqual(doc.clips[0]!.tracks[0]!.keys.map(key => key.time), [0.25, 0.75, 1.5]);
  assert.equal(doc.clips[0]!.tracks[1]!.keys[0]!.time, 0.5);
  doc.undo();
  assert.equal(doc.clips, before);
  assert.equal(doc.updateKeys('clip-1', keys, {}), false);
  assert.equal(doc.canRedo, true);
  doc.redo();
  assert.deepEqual(keys.map(key => key.time), [0.25, 0, 0.5]);
});

test('duplication requires a different free time and never overwrites source or destination keys', () => {
  const doc = document();
  doc.insertKey('clip-1', 'bone', 'bone-1', 'x', 0, 10, 'stepped');
  doc.insertKey('clip-1', 'bone', 'bone-1', 'x', 1, 20);
  const keys = [{ track: 0, time: 0 }];
  const before = doc.clips;
  assert.throws(() => doc.updateKeys('clip-1', keys, {}, true), /different time/);
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: 0 }, true), /different time/);
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: 1 }, true), /Key times/);
  assert.equal(doc.clips, before);
  assert.equal(doc.updateKeys('clip-1', keys, { time: 0.5, value: 15, easing: 'linear' }, true), true);
  assert.deepEqual(doc.clips[0]!.tracks[0]!.keys.map(key => [key.time, key.value, key.easing]),
    [[0, 10, 'stepped'], [0.5, 15, 'linear'], [1, 20, 'linear']]);
  doc.undo();
  assert.equal(doc.clips, before);
  doc.redo();
  assert.equal(doc.clips[0]!.tracks[0]!.keys.length, 3);
});

test('key updates and deletion validate references, deduplicate selection, and remove empty tracks', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, 0.5);
  doc.insertKey('clip-1', 'artwork', 'b', 'x', 0, 3);
  const before = doc.clips;
  for (const keys of [[{ track: 0, time: 0.1 }], [{ track: 5, time: 0 }], [{ track: 0.5, time: 0 }]]) {
    assert.throws(() => doc.updateKeys('clip-1', keys, { value: 0.1 }), /Unknown.*key/);
    assert.throws(() => doc.deleteKeys('clip-1', keys), /Unknown.*key/);
    assert.equal(doc.clips, before);
  }
  assert.throws(() => doc.updateKeys('clip-1', [{ track: 0, time: 0 }, { track: 1, time: 0 }], { value: 2 }));
  assert.equal(doc.clips, before);
  assert.equal(doc.updateKeys('clip-1', [], { value: 9 }), false);
  assert.equal(doc.deleteKeys('clip-1', []), false);
  assert.equal(doc.updateKeys('clip-1', [{ track: 0, time: 0 }], { value: 0.7, easing: 'stepped' }), true);
  assert.equal(doc.clips[0]!.tracks[0]!.keys[0]!.value, 0.7);
  assert.equal(doc.deleteKeys('clip-1', [{ track: 0, time: 0 }, { track: 0, time: 0 }]), true);
  assert.equal(doc.clips[0]!.tracks.length, 1);
  assert.equal(doc.clips[0]!.tracks[0]!.id, 'b');
  doc.undo();
  assert.equal(doc.clips[0]!.tracks.length, 2);
  doc.undo();
  assert.equal(doc.clips, before);
});

test('hidden and locked targets, ancestors, and locked descendants protect timeline authoring', () => {
  const doc = document(scene([
    group('hidden', [leaf('hidden-child')], { visible: false }),
    group('locked', [leaf('locked-child')], { locked: true }),
    group('parent', [leaf('protected', { locked: true }), leaf('free')]),
  ]));
  for (const id of ['hidden', 'hidden-child', 'locked', 'locked-child', 'protected']) {
    assert.throws(() => doc.insertKey('clip-1', 'artwork', id, 'opacity', 0, 0.5), /hidden|locked/);
  }
  assert.throws(() => doc.insertKey('clip-1', 'artwork', 'parent', 'x', 0, 2), /locked/);
  assert.equal(doc.insertKey('clip-1', 'artwork', 'parent', 'opacity', 0, 0.5), true);
  doc.insertKey('clip-1', 'artwork', 'free', 'x', 0, 1);
  doc.setMode('setup');
  doc.setLocked('free', true);
  doc.setAnimating(true);
  const before = doc.clips;
  assert.throws(() => doc.updateKeys('clip-1', [{ track: 1, time: 0 }], { value: 2 }), /locked/);
  assert.throws(() => doc.deleteKeys('clip-1', [{ track: 1, time: 0 }]), /locked/);
  assert.equal(doc.clips, before);
});

test('structural deletion prunes all clips in the same history transaction and undo restores tracks', () => {
  const doc = document(scene([group('g', [leaf('a')]), leaf('b')]));
  doc.setMode('setup');
  doc.createBone('bone-1', { x: 30, y: 20 }, { x: 40, y: 20 });
  doc.setAnimating(true);
  for (const name of ['Walk', 'Run']) {
    if (name === 'Run') doc.createClip(name);
    const clipId = doc.clips.at(-1)!.id;
    doc.insertKey(clipId, 'bone', 'bone-1', 'x', 0, 10);
    doc.insertKey(clipId, 'bone', 'bone-2', 'rotation', 1, 1);
    doc.insertKey(clipId, 'artwork', 'a', 'x', 0, 2);
    doc.insertKey(clipId, 'artwork', 'b', 'opacity', 0, 0.7);
  }
  const authored = doc.clips;
  doc.setMode('setup');
  doc.deleteBone('bone-1');
  assert.equal(doc.clips.every(clip => clip.tracks.length === 2), true);
  doc.undo();
  assert.equal(doc.clips, authored);
  assert.equal(doc.rig.bones.length, 2);
  doc.select(['g']);
  doc.remove();
  assert.equal(doc.clips.every(clip => clip.tracks.length === 3 && !clip.tracks.some(track => track.id === 'a')), true);
  doc.undo();
  assert.equal(doc.clips, authored);
  assert.equal(doc.nodes.has('a'), true);
  doc.redo();
  assert.equal(doc.nodes.has('a'), false);
});

test('duplication and grouping retain stable targets; ungroup prunes only removed group tracks', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 2);
  const authored = doc.clips;
  doc.setMode('setup');
  doc.select(['a']);
  doc.duplicate();
  assert.equal(doc.clips, authored);
  assert.equal(doc.clips[0]!.tracks[0]!.id, 'a');
  doc.select(['a', 'b']);
  doc.group();
  const groupId = doc.selection[0]!;
  assert.equal(doc.clips, authored);
  doc.setAnimating(true);
  doc.insertKey('clip-1', 'artwork', groupId, 'rotation', 0, 1);
  const withGroup = doc.clips;
  doc.setMode('setup');
  doc.ungroup();
  assert.deepEqual(doc.clips[0]!.tracks.map(track => track.id), ['a']);
  doc.undo();
  assert.equal(doc.clips, withGroup);
});

test('QR decomposition reconstructs shear, reflection and rotation with signed scaleY', () => {
  for (const matrix of [
    [2, 1, 4, 3, 7, -9], [0, -2, -3, 5, -4, 11], [-2, 0, 1, 3, 0, 0],
    multiply(transform(8, 9, 0.7, 2, -3), [1, 0, 1.5, 1, 0, 0]),
  ] as Affine[]) {
    const { values, residual } = decomposeTransform(matrix);
    assert.ok(values.scaleX > 0);
    assert.equal(Math.sign(values.scaleY), Math.sign(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
    nearMatrix(multiply(transform(values.x, values.y, values.rotation, values.scaleX, values.scaleY), residual), matrix);
    assert.equal(Object.isFrozen(values), true);
    assert.equal(Object.isFrozen(residual), true);
  }
  assert.throws(() => decomposeTransform([1, 2, 2, 4, 0, 0]), /singular/);
  assert.throws(() => decomposeTransform([1, 0, 0, 1, NaN, 0]), /finite/);
});

test('rest defaults and compiled seeking ignore transient Pose and preserve shear through the residual adapter', () => {
  const sheared: Affine = Object.freeze([2, 1, 4, 3, 7, -9]);
  const doc = document(scene([leaf('a', { transform: sheared, opacity: 0.8 }), leaf('b')]));
  doc.setMode('pose');
  doc.setBoneLocal('bone-1', transform(100, 200, 1));
  doc.setAnimating(true);
  const defaults = animationDefaults(doc.scene, doc.rig);
  assert.equal(defaults.bones['bone-1']!.x, 10);
  assert.equal(defaults.bones['bone-1']!.y, 20);
  assert.equal(defaults.artwork['root']!.opacity, 1);
  assert.equal(Object.keys(defaults.artwork).length, 3);
  assert.equal(Object.isFrozen(defaults), true);
  assert.equal(Object.isFrozen(defaults.bones), true);
  assert.equal(Object.isFrozen(defaults.artwork['a']), true);
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 0);
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 2, Math.PI);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 7);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 2, 27);
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, 0.8, 'stepped');
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 2, 0.2);
  const authored = doc.clips;
  const rig = doc.rig;
  const source = doc.scene;
  const evaluator = compileAnimation({ artboardId: 'root', defaults, clips: doc.clips })[0]!;
  const middle = evaluator.evaluate(1);
  nearMatrix(middle.bonePose['bone-1']!, transform(10, 20, Math.PI / 2));
  nearMatrix(multiply(middle.artwork['a']!.transform, decomposeTransform(sheared).residual), [2, 1, 4, 3, 17, -9]);
  assert.equal(middle.artwork['a']!.opacity, 0.8);
  assert.equal(evaluator.evaluate(2).artwork['a']!.opacity, 0.2);
  nearMatrix(evaluator.evaluate(0).bonePose['bone-1']!, transform(10, 20));
  assert.equal(doc.clips, authored);
  assert.equal(doc.rig, rig);
  assert.equal(doc.scene, source);
  assert.equal(middle.artwork['a']!.opacity, 0.8);
});

test('stage artwork gestures key absolute local values, selected roots only, without mutating rest or Pose', () => {
  const doc = document(scene([group('g', [leaf('a')], { transform: transform(10, 20, Math.PI / 2) })]));
  const rest = doc.scene, rig = doc.rig, original = doc.clips[0]!;
  const edited = stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, original, 1, ['g', 'a'], transform(12, -8));
  // A pure translation keys only the channels it changed.
  assert.deepEqual(edited.tracks.map(track => track.property).sort(), ['x', 'y']);
  assert.ok(edited.tracks.every(track => track.id === 'g' && track.keys[0]!.time === 1));
  const frame = evaluateAnimationPreview(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, edited, 1);
  nearMatrix(frame.artwork.get('g')!.world, multiply(transform(12, -8), rest.root.children[0]!.transform));
  doc.setClipKeys(edited);
  assert.equal(doc.scene, rest); assert.equal(doc.rig, rig);
  assert.equal(doc.undoLabel, 'Set animation keys');
  doc.undo(); assert.equal(doc.clips[0], original);
  doc.redo(); assert.equal(doc.clips[0]!.tracks.length, 2);
});

test('clip gesture previews are cumulative, unsavable while active, cancel/no-op preserve redo and commits validate atomically', () => {
  const doc = document(), clip = doc.clips[0]!;
  doc.insertKey(clip.id, 'artwork', 'a', 'x', 0, 3); doc.undo();
  const before = doc.clips;
  doc.beginClipGesture(clip.id, 'Stage');
  assert.throws(() => doc.projectState(), /gesture/);
  for (const x of [5, 10, 15]) doc.previewClip(stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(x, 0)));
  assert.equal(doc.clips[0]!.tracks.find(track => track.property === 'x')!.keys[0]!.value, 15);
  doc.cancelGesture(); assert.equal(doc.clips, before); assert.equal(doc.canRedo, true);
  doc.beginClipGesture(clip.id, 'Stage'); doc.previewClip(clip);
  assert.equal(doc.commitGesture(), false); assert.equal(doc.canRedo, true);
  doc.setCommitValidator(() => { throw new Error('Project capacity'); });
  assert.throws(() => doc.setClipKeys(stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(5, 0))), /capacity/);
  assert.equal(doc.clips, before); assert.equal(doc.canRedo, true);
  doc.setCommitValidator(null);
  assert.equal(doc.setClipKeys(stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(5, 0))), true);
  assert.equal(doc.canRedo, false);
});

test('stage rotations retain full-turn clip channels and explicit Set key preserves an unwrapped sample', () => {
  const doc = document(), id = doc.clips[0]!.id;
  doc.insertKey(id, 'artwork', 'a', 'rotation', 0, Math.PI * 4);
  const clip = doc.clips[0]!;
  const set = captureTransformKeys(doc.scene, doc.rig, clip, 1, [{ target: 'artwork', id: 'a' }]);
  assert.equal(set.tracks.find(track => track.property === 'rotation')!.keys.at(-1)!.value, Math.PI * 4);
  const rotated = stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(0, 0, Math.PI / 4));
  assert.ok(Math.abs(rotated.tracks.find(track => track.property === 'rotation')!.keys.at(-1)!.value - Math.PI * 4.25) < 1e-9);
});

test('bone stage endpoint stretching authors clip channels only and reaches the target with a fixed rest shear', () => {
  const doc = new ArtworkDocument(scene());
  doc.createBone(null, { x: 10, y: 20 }, { x: 30, y: 20 });
  doc.setBoneLocal('bone-1', [1, 0, 0.4, 1, 10, 20]);
  doc.setAnimating(true); doc.createClip('Reach');
  const sceneBefore = doc.scene, rigBefore = doc.rig, clip = doc.clips[0]!;
  const edited = stageBoneKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, 'bone-1', { kind: 'endpoint', point: { x: 50, y: 60 } });
  const frame = evaluateAnimationPreview(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, edited, 1);
  const bone = evaluateRig(frame.rig, 'pose')[0]!;
  assert.ok(Math.hypot(bone.end.x - 50, bone.end.y - 60) < 1e-9);
  doc.setClipKeys(edited);
  assert.equal(doc.scene, sceneBefore); assert.equal(doc.rig, rigBefore);
  assert.equal(doc.rig.bones[0]!.length, 20);
});

test('stage edits reject unrepresentable new artwork shear and protected targets atomically', () => {
  const doc = document(scene([group('g', [leaf('a')], { transform: transform(0, 0, 0, 2, 1) })]));
  const clip = doc.clips[0]!, before = doc.clips;
  assert.throws(() => stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(0, 0, Math.PI / 4)), /shear/);
  assert.equal(doc.clips, before);
  const locked = document(scene([leaf('a', { locked: true })]));
  const edited = stageArtworkKeys(locked.scene, locked.rig, locked.bindings, locked.weightedBindings, locked.clips[0]!, 1, ['a'], transform(5, 0));
  assert.throws(() => locked.setClipKeys(edited), /locked/);
  assert.equal(locked.clips[0]!.tracks.length, 0);
});
