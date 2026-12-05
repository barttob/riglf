import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, inverse, transform, transformPoint } from '../src/math/affine.ts';
import type { Point } from '../src/math/affine.ts';
import { createRigBone, EMPTY_RIG, evaluateRig, setRigLocal } from '../src/rig/authoring.ts';
import type { RigState } from '../src/rig/authoring.ts';
import { applyWeightStroke, MAX_WEIGHT_BRUSH_RADIUS, MAX_WEIGHT_STROKE_POINTS, MIN_WEIGHT_BRUSH_RADIUS,
  setWeightedVertexWeight } from '../src/rig/weight-edit.ts';
import type { WeightBrush, WeightVertex } from '../src/rig/weight-edit.ts';
import { automaticWeightSettings, automaticWeightedBinding, evaluateWeighted } from '../src/rig/weighted.ts';
import type { WeightedBinding } from '../src/rig/weighted.ts';
import type { GroupNode, PaintStyle, PathNode, SvgScene } from '../src/scene/types.ts';

const PAINT: PaintStyle = {
  fill: '#f80', stroke: null, fillRule: 'evenodd', fillOpacity: 1, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
};
const VERTEX: WeightVertex = { part: 0, contour: 0, vertex: 0 };
const ADD: WeightBrush = { operation: 'add', radius: 20, strength: 0.5 };
const SQUARE = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
function rigWith(ids: readonly string[]): RigState {
  let rig = EMPTY_RIG;
  for (const id of ids) rig = createRigBone(rig, id, null, { x: 0, y: 0 }, { x: 40, y: 0 });
  return rig;
}
function bindingWith(rig: RigState, weights: readonly number[] = [0.25, 0.75]): WeightedBinding {
  const bones = evaluateRig(rig, 'setup');
  return Object.freeze({
    nodeId: 'art', spacing: 10, boneIds: Object.freeze(bones.map(bone => bone.id)),
    inverseBinds: Object.freeze(bones.map(bone => Object.freeze(inverse(bone.world)))), warnings: Object.freeze([]),
    parts: Object.freeze([Object.freeze({ fill: '#f80', opacity: 1, contours: Object.freeze([
      Object.freeze(SQUARE.map(point => Object.freeze({ point: Object.freeze({ ...point }),
        influences: Object.freeze(weights.flatMap((weight, bone) => weight ? [Object.freeze({ bone, weight })] : [])),
      }))),
    ]) })]),
  });
}
function weight(binding: WeightedBinding, boneId: string, vertex: WeightVertex = VERTEX): number {
  const bone = binding.boneIds.indexOf(boneId);
  return binding.parts[vertex.part]!.contours[vertex.contour]![vertex.vertex]!.influences
    .find(influence => influence.bone === bone)?.weight ?? 0;
}
function valid(binding: WeightedBinding): void {
  for (const part of binding.parts) for (const ring of part.contours) for (const sample of ring) {
    assert.ok(sample.influences.length > 0 && sample.influences.length <= 4);
    assert.ok(Math.abs(sample.influences.reduce((sum, influence) => sum + influence.weight, 0) - 1) < 1e-12);
    assert.equal(new Set(sample.influences.map(influence => influence.bone)).size, sample.influences.length);
    assert.ok(sample.influences.every(influence => influence.weight > 0 && influence.weight <= 1
      && Number.isInteger(influence.bone) && influence.bone >= 0 && influence.bone < binding.boneIds.length));
  }
}
function near(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
}
function artwork(patch: Partial<PathNode> = {}): PathNode {
  return { id: 'art', sourceId: null, name: 'Art', kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, clipPath: null, paint: PAINT,
    commands: parsePath('M0 0 H40 V40 H0 Z'), ...patch };
}
function group(children: readonly PathNode[], patch: Partial<GroupNode> = {}): GroupNode {
  return { id: 'group', sourceId: null, name: 'Group', kind: 'group', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, clipPath: null, paint: PAINT, children, ...patch };
}
function documentFixture(): { doc: ArtworkDocument; first: string; second: string } {
  const root = group([], { id: 'root', children: [group([artwork(), artwork({ id: 'other' })])] });
  const scene: SvgScene = { width: 100, height: 100, viewBox: { minX: 0, minY: 0, width: 100, height: 100 },
    preserveAspectRatio: 'none', root, title: '', description: '', clipPaths: [] };
  const doc = new ArtworkDocument(scene);
  doc.createBone(null, { x: 0, y: 0 }, { x: 40, y: 0 });
  const first = doc.rigSelection!.id;
  doc.createBone(null, { x: 0, y: 0 }, { x: 40, y: 0 });
  const second = doc.rigSelection!.id;
  doc.select(['art', 'other']);
  doc.bindWeighted(10);
  return { doc, first, second };
}

test('absolute scalar reserves even tiny selected weights before top-three pruning and shares untouched paths', () => {
  const rig = rigWith(['a', 'b', 'c', 'd', 'selected']);
  const original = bindingWith(rig, [0.25, 0.25, 0.25, 0.25]);
  const untouched = original.parts[0]!.contours[0]![1]!;
  const edited = setWeightedVertexWeight(original, rig, 'selected', [VERTEX, VERTEX], 0.01);
  assert.equal(weight(edited, 'selected'), 0.01);
  assert.equal(weight(edited, 'd'), 0);
  for (const id of ['a', 'b', 'c']) near(weight(edited, id), 0.33);
  assert.equal(edited.parts[0]!.contours[0]![1], untouched);
  assert.equal(edited.parts[0]!.contours[0]![0]!.point, original.parts[0]!.contours[0]![0]!.point);
  assert.equal(original.parts[0]!.contours[0]![0]!.influences.length, 4);
  assert.equal(edited.boneIds, original.boneIds);
  assert.equal(edited.inverseBinds, original.inverseBinds);
  assert.ok(Object.isFrozen(edited.parts[0]!.contours[0]![0]!.influences));
  valid(edited);
  const tiny = setWeightedVertexWeight(original, rig, 'selected', [VERTEX], Number.MIN_VALUE);
  assert.equal(weight(tiny, 'selected'), Number.MIN_VALUE);
  valid(tiny);
});

test('absolute scalar scales other influences proportionally, assigns fully, and removes without residual target', () => {
  const rig = rigWith(['a', 'b', 'c']);
  const original = bindingWith(rig, [0.2, 0.3, 0.5]);
  const edited = setWeightedVertexWeight(original, rig, 'a', [VERTEX], 0.6);
  assert.equal(weight(edited, 'a'), 0.6);
  near(weight(edited, 'b'), 0.15); near(weight(edited, 'c'), 0.25);
  const removed = setWeightedVertexWeight(edited, rig, 'a', [VERTEX], 0);
  assert.equal(weight(removed, 'a'), 0);
  near(weight(removed, 'b'), 0.375); near(weight(removed, 'c'), 0.625);
  const assigned = setWeightedVertexWeight(removed, rig, 'a', [VERTEX], 1);
  assert.deepEqual(assigned.parts[0]!.contours[0]![0]!.influences, [{ bone: 0, weight: 1 }]);
  for (const binding of [edited, removed, assigned]) valid(binding);
});

test('removing the sole influence falls back to nearest other rest segment with lexical ties; one-bone rig stays normalized', () => {
  let rig = createRigBone(EMPTY_RIG, 'selected', null, { x: 0, y: 0 }, { x: 10, y: 0 });
  rig = createRigBone(rig, 'z', null, { x: -100, y: 1 }, { x: 100, y: 1 });
  rig = createRigBone(rig, 'a', null, { x: -100, y: -1 }, { x: 100, y: -1 });
  rig = createRigBone(rig, 'near-joint', null, { x: 2, y: 0 }, { x: 3, y: 0 });
  const original = bindingWith(rig, [1]);
  const removed = setWeightedVertexWeight(original, rig, 'selected', [VERTEX], 0);
  assert.equal(weight(removed, 'selected'), 0);
  assert.equal(weight(removed, 'a'), 1);
  valid(removed);
  const partial = setWeightedVertexWeight(original, rig, 'selected', [VERTEX], 0.3);
  assert.equal(weight(partial, 'selected'), 0.3); near(weight(partial, 'a'), 0.7);
  const singleRig = rigWith(['only']);
  const single = bindingWith(singleRig, [1]);
  assert.equal(setWeightedVertexWeight(single, singleRig, 'only', [VERTEX], 0), single);
  assert.equal(setWeightedVertexWeight(single, singleRig, 'only', [VERTEX], 0.3), single);
  assert.equal(applyWeightStroke(single, singleRig, 'only', SQUARE, { ...ADD, operation: 'subtract' }), single);
});

test('new bone appends a stable palette slot with inverse rest world and known posed coordinates', () => {
  const beforeRig = rigWith(['a']);
  const original = bindingWith(beforeRig, [1]);
  let rig = createRigBone(beforeRig, 'new', null, { x: 10, y: 20 }, { x: 10, y: 40 });
  const edited = setWeightedVertexWeight(original, rig, 'new', [VERTEX], 1);
  assert.deepEqual(edited.boneIds, ['a', 'new']);
  assert.equal(edited.inverseBinds[0], original.inverseBinds[0]);
  const rest = evaluateRig(rig, 'setup').find(bone => bone.id === 'new')!;
  assert.deepEqual(edited.inverseBinds[1], inverse(rest.world));
  assert.equal(weight(edited, 'new'), 1);
  rig = setRigLocal(rig, 'new', transform(30, 40), 'pose');
  const posed = evaluateWeighted(edited, rig, 'pose').parts[0]!.contours[0]![0]!;
  near(posed.x, 10); near(posed.y, 50);
  valid(edited);
  assert.equal(setWeightedVertexWeight(original, rig, 'new', [VERTEX], 0), original);
});

test('numeric document commands preserve independent selections and scene, and have known blended pose', () => {
  const { doc, first, second } = documentFixture();
  doc.selectBone({ id: first, part: 'bone' });
  const selection = doc.selection, selectedBone = doc.rigSelection;
  const scene = doc.scene, rig = doc.rig, rigid = doc.bindings, old = doc.weightedBindings;
  assert.equal(doc.setVertexWeight('art', first, [VERTEX], 0.25), true);
  assert.equal(doc.selection, selection); assert.equal(doc.rigSelection, selectedBone);
  assert.equal(doc.scene, scene); assert.equal(doc.rig, rig); assert.equal(doc.bindings, rigid);
  assert.equal(doc.weightedBindings.get('other'), old.get('other'));
  assert.equal(weight(doc.weightedBindings.get('art')!, first), 0.25);
  doc.setMode('pose');
  doc.setBoneLocal(second, transform(0, 20));
  const posed = evaluateWeighted(doc.weightedBindings.get('art')!, doc.rig, 'pose').parts[0]!.contours[0]![0]!;
  near(posed.x, 0); near(posed.y, 15);
});

test('numeric no-ops, empty selections and invalid edits preserve redo atomically', () => {
  const { doc, first } = documentFixture();
  const baseline = doc.weightedBindings;
  doc.setVertexWeight('art', first, [VERTEX], 1); doc.undo();
  const redo = doc.redoLabel, undo = doc.undoLabel;
  assert.equal(doc.setVertexWeight('art', first, [VERTEX], 0.5), false);
  assert.equal(doc.setVertexWeight('art', first, [], 1), false);
  const invalidVertices: readonly WeightVertex[][] = [
    [VERTEX, { ...VERTEX, vertex: 99999 }], [{ ...VERTEX, part: -1 }],
    [{ ...VERTEX, contour: 0.5 }], [{ ...VERTEX, vertex: Number.NaN }],
  ];
  for (const vertices of invalidVertices) assert.throws(() => doc.setVertexWeight('art', first, vertices, 1));
  for (const value of [-1, 1.01, Infinity, Number.NaN]) assert.throws(() => doc.setVertexWeight('art', first, [VERTEX], value));
  assert.throws(() => doc.setVertexWeight('art', 'missing', [VERTEX], 1));
  assert.throws(() => doc.setVertexWeight('missing', first, [VERTEX], 1));
  assert.throws(() => doc.setVertexWeight('group', first, [VERTEX], 1));
  assert.equal(doc.weightedBindings, baseline); assert.equal(doc.undoLabel, undo); assert.equal(doc.redoLabel, redo);
  assert.equal(doc.redo(), true);
  assert.equal(weight(doc.weightedBindings.get('art')!, first), 1);
});

test('brush uses linear radial falloff and moves toward one/zero, not an additive unnormalized delta', () => {
  const rig = rigWith(['a', 'b']), original = bindingWith(rig);
  const added = applyWeightStroke(original, rig, 'a', [{ x: 0, y: 0 }], ADD);
  near(weight(added, 'a'), 0.625);
  near(weight(added, 'a', { ...VERTEX, vertex: 1 }), 0.4375);
  const subtracted = applyWeightStroke(original, rig, 'a', [{ x: 0, y: 0 }], { ...ADD, operation: 'subtract' });
  near(weight(subtracted, 'a'), 0.125);
  const boundary = applyWeightStroke(original, rig, 'a', [{ x: -20, y: 0 }], ADD);
  assert.equal(boundary, original);
  for (const binding of [added, subtracted]) valid(binding);
});

test('dabs follow path geometry, not pointer event density; repeated passes accumulate; previews are deterministic', () => {
  const rig = rigWith(['a', 'b']), original = bindingWith(rig);
  const sparse = [{ x: -20, y: -5 }, { x: 30, y: -5 }];
  const dense = Array.from({ length: 51 }, (_, index) => ({ x: index - 20, y: -5 }));
  const expected = applyWeightStroke(original, rig, 'a', sparse, ADD);
  const actual = applyWeightStroke(original, rig, 'a', dense, ADD);
  const twice = applyWeightStroke(original, rig, 'a', [...dense, ...dense.toReversed()], ADD);
  for (let vertex = 0; vertex < SQUARE.length; vertex++) {
    near(weight(actual, 'a', { ...VERTEX, vertex }), weight(expected, 'a', { ...VERTEX, vertex }));
    assert.ok(weight(twice, 'a', { ...VERTEX, vertex }) > weight(expected, 'a', { ...VERTEX, vertex }));
    assert.ok(weight(twice, 'a', { ...VERTEX, vertex }) < 1);
  }
  assert.equal(actual.parts[0]!.contours[0]!.length, original.parts[0]!.contours[0]!.length);
  for (const operation of ['add', 'subtract', 'smooth'] as const) {
    const result = applyWeightStroke(original, rig, 'a', sparse, { ...ADD, operation });
    valid(result);
  }
  const { doc, first } = documentFixture();
  const baseline = doc.weightedBindings.get('art')!;
  doc.beginWeightGesture('art', first, 'Paint weights');
  doc.previewWeightStroke(sparse.slice(0, 1), ADD);
  doc.previewWeightStroke(sparse, ADD);
  const once = doc.weightedBindings.get('art')!;
  doc.previewWeightStroke(sparse, ADD);
  assert.deepEqual(doc.weightedBindings.get('art'), once);
  assert.deepEqual(once, applyWeightStroke(baseline, doc.rig, first, sparse, ADD));
  doc.cancelGesture();
});

test('smooth reads previous/self/next from the baseline closed ring, never across holes or parts', () => {
  const rig = rigWith(['a', 'b']);
  const base = bindingWith(rig, [0, 1]);
  const outer = setWeightedVertexWeight(base, rig, 'a', [VERTEX], 1).parts[0]!.contours[0]!;
  const allOne = bindingWith(rig, [1]).parts[0]!.contours[0]!;
  const original: WeightedBinding = { ...base, parts: [
    { ...base.parts[0]!, contours: [outer, allOne] }, { ...base.parts[0]!, contours: [allOne] },
  ] };
  // A radius-1 full-strength stamp exactly on one vertex reaches its baseline neighbor average.
  const brush: WeightBrush = { operation: 'smooth', radius: 1, strength: 1 };
  for (const [vertex, expected] of [1 / 3, 1 / 3, 0, 1 / 3].entries()) {
    const result = applyWeightStroke(original, rig, 'a', [SQUARE[vertex]!], brush);
    near(weight(result, 'a', { ...VERTEX, vertex }), expected);
    assert.equal(result.parts[0]!.contours[1], allOne);
    assert.equal(result.parts[1], original.parts[1]);
    valid(result);
  }
});

test('auto-smooth blends changed vertices with painted neighbours and leaves untouched ones alone', () => {
  const rig = rigWith(['a', 'b']), original = bindingWith(rig);
  const stamp: WeightBrush = { operation: 'add', radius: 1, strength: 1 };
  near(weight(applyWeightStroke(original, rig, 'a', [{ x: 0, y: 0 }], stamp), 'a'), 1);
  const smoothed = applyWeightStroke(original, rig, 'a', [{ x: 0, y: 0 }], { ...stamp, autoSmooth: true });
  near(weight(smoothed, 'a'), 0.75);
  for (const vertex of [1, 2, 3]) near(weight(smoothed, 'a', { ...VERTEX, vertex }), 0.25);
  valid(smoothed);
  assert.throws(() => applyWeightStroke(original, rig, 'a', [], { ...stamp, autoSmooth: 1 as unknown as boolean }), /auto-smooth/);
});

test('every stroke operation retains at most four normalized influences and a nonzero selected scalar', () => {
  const rig = rigWith(['a', 'b', 'c', 'd', 'selected']);
  const original = bindingWith(rig, [0.25, 0.25, 0.25, 0.25]);
  for (const operation of ['add', 'subtract', 'smooth'] as const) {
    const starting = operation === 'add' ? original : setWeightedVertexWeight(original, rig, 'selected', [VERTEX], 0.01);
    const result = applyWeightStroke(starting, rig, 'selected', [{ x: 0, y: 0 }], { ...ADD, operation });
    valid(result);
    assert.ok(weight(result, 'selected') > 0);
  }
});

test('one stroke creates one shared undo entry and previews mutate only target binding snapshots', () => {
  const { doc, first } = documentFixture();
  doc.selectBone({ id: first, part: 'joint' });
  const baseline = doc.weightedBindings, scene = doc.scene, rig = doc.rig, selection = doc.selection;
  const selectedBone = doc.rigSelection, rigid = doc.bindings, undo = doc.undoLabel;
  doc.beginWeightGesture('art', first, 'Paint weights');
  for (const point of [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }]) {
    doc.previewWeightStroke([{ x: 0, y: 0 }, point], ADD);
    assert.equal(doc.scene, scene); assert.equal(doc.rig, rig); assert.equal(doc.bindings, rigid);
    assert.equal(doc.selection, selection); assert.equal(doc.rigSelection, selectedBone);
    assert.equal(doc.undoLabel, undo); assert.equal(doc.weightedBindings.get('other'), baseline.get('other'));
    valid(doc.weightedBindings.get('art')!);
  }
  const after = doc.weightedBindings;
  assert.equal(doc.commitGesture(), true); assert.equal(doc.undoLabel, 'Paint weights');
  assert.equal(doc.undo(), true); assert.equal(doc.weightedBindings, baseline); assert.equal(doc.undoLabel, undo);
  assert.equal(doc.redo(), true); assert.equal(doc.weightedBindings, after);
});

test('cancel, empty-path return-to-start and no-op strokes preserve redo and restore the original map', () => {
  const { doc, first } = documentFixture();
  doc.setVertexWeight('art', first, [VERTEX], 1); doc.undo();
  const baseline = doc.weightedBindings, redo = doc.redoLabel;
  doc.beginWeightGesture('art', first, 'Cancelled'); doc.previewWeightStroke(SQUARE, ADD); doc.cancelGesture();
  assert.equal(doc.weightedBindings, baseline); assert.equal(doc.redoLabel, redo);
  doc.beginWeightGesture('art', first, 'Return to start'); doc.previewWeightStroke(SQUARE, ADD);
  doc.previewWeightStroke([], ADD);
  assert.equal(doc.commitGesture(), false); assert.equal(doc.weightedBindings, baseline); assert.equal(doc.redoLabel, redo);
  for (const points of [[], [{ x: 10000, y: 10000 }]]) {
    doc.beginWeightGesture('art', first, 'Miss'); doc.previewWeightStroke(points, ADD);
    assert.equal(doc.commitGesture(), false); assert.equal(doc.redoLabel, redo);
  }
  doc.beginWeightGesture('art', first, 'Zero strength'); doc.previewWeightStroke(SQUARE, { ...ADD, strength: 0 });
  assert.equal(doc.commitGesture(), false); assert.equal(doc.weightedBindings, baseline); assert.equal(doc.redoLabel, redo);
});

test('weight gestures share exclusion and cancellation with bone/artwork history', () => {
  const { doc, first } = documentFixture();
  const baseline = doc.weightedBindings;
  doc.beginWeightGesture('art', first, 'Paint'); doc.previewWeightStroke(SQUARE, ADD);
  for (const command of [() => doc.undo(), () => doc.redo(), () => doc.setMode('pose'),
    () => doc.select(['art']), () => doc.selectBone(null), () => doc.beginGesture('Move'),
    () => doc.beginBoneGesture(first, 'Bone'), () => doc.setVertexWeight('art', first, [VERTEX], 1),
    () => doc.beginWeightGesture('art', first, 'Other')]) assert.throws(command, /gesture/);
  doc.cancelGesture(); assert.equal(doc.weightedBindings, baseline);
  doc.beginBoneGesture(first, 'Bone');
  assert.throws(() => doc.beginWeightGesture('art', first, 'Paint'), /gesture/); doc.cancelGesture();
  doc.select(['art']); doc.beginGesture('Artwork');
  assert.throws(() => doc.previewWeightStroke(SQUARE, ADD), /No weight gesture/); doc.cancelGesture();
  assert.throws(() => doc.previewWeightStroke(SQUARE, ADD), /No weight gesture/);
});

test('invalid stroke geometry and brush parameters leave an existing preview and redo untouched', () => {
  const { doc, first } = documentFixture();
  doc.setVertexWeight('art', first, [VERTEX], 1); doc.undo();
  const redo = doc.redoLabel;
  doc.beginWeightGesture('art', first, 'Paint'); doc.previewWeightStroke(SQUARE, ADD);
  const preview = doc.weightedBindings;
  const badBrushes: WeightBrush[] = [
    ...[0, MIN_WEIGHT_BRUSH_RADIUS - 0.1, MAX_WEIGHT_BRUSH_RADIUS + 0.1, Infinity, Number.NaN].map(radius => ({ ...ADD, radius })),
    ...[-0.1, 1.1, Infinity, Number.NaN].map(strength => ({ ...ADD, strength })),
    { ...ADD, operation: 'unknown' as WeightBrush['operation'] },
  ];
  for (const brush of badBrushes) assert.throws(() => doc.previewWeightStroke(SQUARE, brush));
  for (const points of [[{ x: Number.NaN, y: 0 }], [{ x: 0, y: Infinity }],
    Array.from({ length: MAX_WEIGHT_STROKE_POINTS + 1 }, () => ({ x: 0, y: 0 }))]) {
    assert.throws(() => doc.previewWeightStroke(points, ADD));
  }
  assert.equal(doc.weightedBindings, preview); assert.equal(doc.redoLabel, redo);
  doc.cancelGesture(); assert.equal(doc.redoLabel, redo);
});

test('weight editing rejects Pose mode, unbound paths, and effective hidden/locked/ancestor clipping', () => {
  for (const protection of ['hidden-path', 'hidden-parent', 'locked-path', 'locked-parent', 'clip-path', 'clip-parent', 'pose', 'unbound']) {
    const { doc, first } = documentFixture();
    if (protection === 'hidden-path') doc.setVisible('art', false);
    if (protection === 'hidden-parent') doc.setVisible('group', false);
    if (protection === 'locked-path') doc.setLocked('art', true);
    if (protection === 'locked-parent') doc.setLocked('group', true);
    if (protection === 'pose') doc.setMode('pose');
    if (protection === 'unbound') { doc.select(['art']); doc.unbindWeighted(); }
    let target = doc;
    if (protection.startsWith('clip-')) {
      const root = doc.scene.root, parent = root.children[0] as GroupNode;
      const children = parent.children.map(node => node.id === 'art' && protection === 'clip-path' ? { ...node, clipPath: 'clip' } : node);
      target = new ArtworkDocument({ ...doc.scene, root: { ...root, children: [{ ...parent, children,
        clipPath: protection === 'clip-parent' ? 'clip' : null }] } });
      target.createBone(null, { x: 0, y: 0 }, { x: 40, y: 0 });
    }
    const weighted = target.weightedBindings, undo = target.undoLabel, redo = target.redoLabel;
    assert.throws(() => target.setVertexWeight('art', first, [VERTEX], 1));
    assert.throws(() => target.beginWeightGesture('art', first, 'Protected'));
    assert.equal(target.weightedBindings, weighted); assert.equal(target.undoLabel, undo); assert.equal(target.redoLabel, redo);
  }
});

test('corrected weights survive artwork transforms, rest rebind, palette additions and shared undo/redo', () => {
  const { doc, first } = documentFixture();
  doc.setVertexWeight('art', first, [VERTEX], 0.125);
  const edited = doc.weightedBindings.get('art')!, originalPoint = edited.parts[0]!.contours[0]![0]!.point;
  doc.select(['group']); doc.transform(transform(20, 30, 0.3, 1.2, 0.8));
  const transformed = doc.weightedBindings.get('art')!;
  assert.equal(transformed.parts[0]!.contours[0]![0]!.influences, edited.parts[0]!.contours[0]![0]!.influences);
  const expected = transformPoint(transform(20, 30, 0.3, 1.2, 0.8), originalPoint);
  near(transformed.parts[0]!.contours[0]![0]!.point.x, expected.x);
  near(transformed.parts[0]!.contours[0]![0]!.point.y, expected.y);
  for (const edit of [() => doc.setBoneLocal(first, transform(10, 5, 0.4)),
    () => doc.createBone(null, { x: 70, y: 20 }, { x: 90, y: 20 })]) {
    const before = doc.weightedBindings;
    assert.equal(edit(), true);
    const after = doc.weightedBindings;
    near(weight(after.get('art')!, first), 0.125);
    const actual = after.get('art')!.parts[0]!.contours[0]![0]!.point;
    near(actual.x, expected.x); near(actual.y, expected.y);
    valid(after.get('art')!);
    doc.undo(); assert.equal(doc.weightedBindings, before);
    doc.redo(); assert.equal(doc.weightedBindings, after);
  }
  const added = doc.rigSelection!.id;
  assert.equal(doc.setVertexWeight('art', added, [VERTEX], 0.2), true);
  assert.equal(weight(doc.weightedBindings.get('art')!, added), 0.2);
});

test('fallback can append a previously absent bone without moving existing palette slots', () => {
  const originalRig = rigWith(['selected']);
  const original = bindingWith(originalRig, [1]);
  const rig = createRigBone(originalRig, 'other', null, { x: 10, y: 20 }, { x: 30, y: 20 });
  const removed = setWeightedVertexWeight(original, rig, 'selected', [VERTEX], 0);
  assert.deepEqual(removed.boneIds, ['selected', 'other']);
  assert.equal(removed.inverseBinds[0], original.inverseBinds[0]);
  assert.deepEqual(removed.inverseBinds[1], inverse(evaluateRig(rig, 'setup')[1]!.world));
  assert.equal(weight(removed, 'selected'), 0); assert.equal(weight(removed, 'other'), 1);
  valid(removed);
});

test('vertex coordinates remain distinct even when immutable sample objects are shared', () => {
  const rig = rigWith(['a', 'b']), base = bindingWith(rig);
  const ring = base.parts[0]!.contours[0]!;
  const original: WeightedBinding = { ...base, parts: [{ ...base.parts[0]!, contours: [ring, ring] }] };
  const edited = setWeightedVertexWeight(original, rig, 'a', [VERTEX], 1);
  assert.equal(weight(edited, 'a'), 1);
  assert.equal(weight(edited, 'a', { ...VERTEX, contour: 1 }), 0.25);
  assert.equal(edited.parts[0]!.contours[1], ring);
});

test('brush bounds are inclusive and finite extreme coordinates never produce invalid weights', () => {
  const rig = rigWith(['a', 'b']), original = bindingWith(rig);
  for (const radius of [MIN_WEIGHT_BRUSH_RADIUS, MAX_WEIGHT_BRUSH_RADIUS]) {
    const result = applyWeightStroke(original, rig, 'a', [{ x: 0, y: 0 }], { ...ADD, radius, strength: 1 });
    assert.equal(weight(result, 'a'), 1); valid(result);
  }
  const points = Array.from({ length: MAX_WEIGHT_STROKE_POINTS }, () => ({ x: 0, y: 0 }));
  const atLimit = applyWeightStroke(original, rig, 'a', points, ADD);
  near(weight(atLimit, 'a'), 0.625); valid(atLimit);
  const extreme = applyWeightStroke(original, rig, 'a', [
    { x: -Number.MAX_VALUE, y: 0 }, { x: Number.MAX_VALUE, y: 0 },
  ], ADD);
  valid(extreme);
  const long = applyWeightStroke(original, rig, 'a', [{ x: -1e300, y: 0 }, { x: 1e300, y: 0 }], ADD);
  valid(long);
});

test('manual numeric and brush corrections retain automatic envelope settings without reapplying them', () => {
  const rig = rigWith(['a', 'b']);
  const automatic = automaticWeightedBinding(bindingWith(rig), rig, automaticWeightSettings(rig, 10));
  const corrected = setWeightedVertexWeight(automatic, rig, 'a', [VERTEX], 0.123);
  near(weight(corrected, 'a'), 0.123);
  assert.equal(corrected.automatic, automatic.automatic);
  const painted = applyWeightStroke(corrected, rig, 'b', [{ x: 0, y: 0 }], ADD);
  assert.equal(painted.automatic, automatic.automatic);
  assert.notDeepEqual(painted.parts, automatic.parts);
  valid(painted);
});

test('recommended automatic ranges fit the artwork, explicit bone influence wins, and hand corrections survive reweighting', () => {
  const { doc, first, second } = documentFixture();
  const binding = doc.weightedBindings.get('art')!;
  assert.ok(!binding.warnings.some(warning => warning.includes('uncovered')), 'Recommended ranges cover every sample');
  const fitted = automaticWeightSettings(doc.rig, binding.spacing, 'balanced', binding);
  // Both bones run along y=0; the farthest sample of the 40×40 square is ~40 away, not the bone length.
  for (const envelope of fitted.bones) assert.ok(envelope.range >= 40 && envelope.range < 80, String(envelope.range));
  doc.setVertexWeight('art', first, [VERTEX], 0.125);
  const corrected = doc.weightedBindings.get('art')!;
  assert.deepEqual(corrected.manual, ['0:0:0']);
  assert.equal(doc.setBoneInfluence(second, { range: 5, softness: 0.25 }), true);
  const reweighted = doc.weightedBindings.get('art')!;
  assert.equal(weight(reweighted, first), 0.125, 'Hand-corrected vertex is kept');
  assert.deepEqual(reweighted.automatic!.bones.find(bone => bone.boneId === second), { boneId: second, range: 5, softness: 0.25 });
  assert.deepEqual(doc.rig.bones.find(bone => bone.id === second)!.influence, { range: 5, softness: 0.25 });
  valid(reweighted);
  doc.undo();
  assert.equal(doc.weightedBindings.get('art'), corrected);
  assert.equal(doc.rig.bones.find(bone => bone.id === second)!.influence, undefined);
  const reset = automaticWeightedBinding(corrected, doc.rig, fitted, false);
  assert.equal(reset.manual, undefined);
  assert.notEqual(weight(reset, first), 0.125);
  assert.throws(() => doc.setBoneInfluence(second, { range: 0, softness: 0.5 }), /range/);
  assert.throws(() => automaticWeightSettings(doc.rig, 10, 'balanced', binding, 1.5), /blend/);
  const tighter = automaticWeightSettings(doc.rig, 10, 'balanced', binding, 0), smoother = automaticWeightSettings(doc.rig, 10, 'balanced', binding, 1);
  assert.equal(tighter.preset, 'tight'); assert.equal(smoother.preset, 'smooth');
  assert.ok(tighter.bones[0]!.range < fitted.bones[0]!.range && fitted.bones[0]!.range < smoother.bones[0]!.range);
});

test('numeric and painted stroke corrections preserve advected gradient colors while changing the pose', () => {
  const rig = rigWith(['a', 'b']), base = bindingWith(rig);
  const binding: WeightedBinding = { ...base, parts: [{ ...base.parts[0]!, layer: 'stroke',
    fill: 'url(#gradient-0)', gradient: { id: 'gradient-0', x1: 0, y1: 0, x2: 10, y2: 0, transform: IDENTITY,
      stops: [{ offset: 0, color: '#f00', opacity: 0.4 }, { offset: 1, color: '#00f', opacity: 0.8 }] } }] };
  const numeric = setWeightedVertexWeight(binding, rig, 'a', [VERTEX], 0.8);
  const painted = applyWeightStroke(numeric, rig, 'b', [{ x: 10, y: 10 }], { operation: 'add', radius: 8, strength: 0.4 });
  const posed = setRigLocal(rig, 'b', transform(0, 4, 0.1), 'pose');
  for (const corrected of [numeric, painted]) {
    const evaluated = evaluateWeighted(corrected, posed, 'pose');
    assert.deepEqual(evaluated.warnings, []);
    const part = evaluated.parts[0]!;
    assert.ok(part.gradient, 'Weight corrections must keep the gradient paint');
    const points = part.contours.flat(), rest = corrected.parts[0]!.contours.flat();
    for (const patch of part.gradient.patches) {
      const toMaterial = inverse(patch.transform);
      for (const index of patch.indices) near(transformPoint(toMaterial, points[index]!).x, rest[index]!.point.x / 10);
    }
  }
});
