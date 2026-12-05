import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAnimationPreview } from '../src/animation/preview.ts';
import type { AnimationClip, Track } from '../src/animation/clips.ts';
import { stageArtworkKeys } from '../src/animation/stage-authoring.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, inverse, multiply, transform, transformPoint, type Affine, type Point } from '../src/math/affine.ts';
import { createRigBone, EMPTY_RIG, evaluateRig, setRigLocal, type RigState } from '../src/rig/authoring.ts';
import { EMPTY_BINDINGS, evaluateRigid, type RigidBinding } from '../src/rig/binding.ts';
import { createWeightedBinding, EMPTY_WEIGHTED_BINDINGS, evaluateWeighted } from '../src/rig/weighted.ts';
import type { GroupNode, PaintStyle, PathNode, SceneNode, SvgScene } from '../src/scene/types.ts';

const PAINT: PaintStyle = {
  fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 0.7, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
};
function path(id: string, local: Affine = IDENTITY): PathNode {
  return { id, sourceId: null, name: id, kind: 'path', sourceKind: 'path', transform: local,
    opacity: 0.8, visible: true, locked: false, clipPath: null, paint: PAINT,
    commands: parsePath('M0 0 H20 V10 H0 Z') };
}
function group(id: string, local: Affine, children: readonly SceneNode[]): GroupNode {
  return { id, sourceId: null, name: id, kind: 'group', transform: local,
    opacity: 0.6, visible: true, locked: false, clipPath: null, paint: PAINT, children };
}
function scene(children: readonly SceneNode[]): SvgScene {
  return { width: 300, height: 200, viewBox: { minX: 0, minY: 0, width: 300, height: 200 },
    preserveAspectRatio: 'none', root: group('root', IDENTITY, children),
    title: '', description: '', clipPaths: [] };
}
function clip(tracks: readonly Track[] = []): AnimationClip {
  return { id: 'clip', name: 'Clip', duration: 2, tracks };
}
function art(id: string, property: 'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY' | 'opacity', value: number): Track {
  return { target: 'artwork', id, property, keys: [{ time: 0, value }] };
}
function bone(id: string, property: 'x' | 'y' | 'rotation', value: number): Track {
  return { target: 'bone', id, property, keys: [{ time: 0, value }] };
}
function capture(artwork: SvgScene, rig: RigState, nodeId: string, boneId: string): RigidBinding {
  return { nodeId, boneId,
    inverseBind: inverse(evaluateRig(rig, 'setup').find(item => item.id === boneId)!.world),
    bindWorld: evaluateRigid(artwork, rig, EMPTY_BINDINGS, 'setup').world(nodeId) };
}
function near(actual: Affine, expected: Affine): void {
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-8,
    `${index}: ${value} != ${expected[index]}`));
}
function nearPoint(actual: Point, expected: Point): void {
  assert.ok(Math.hypot(actual.x - expected.x, actual.y - expected.y) < 1e-8,
    `${actual.x},${actual.y} != ${expected.x},${expected.y}`);
}

test('rigid art tracks move attachments; independent descendants inherit art, not parent bone motion', () => {
  const artwork = scene([
    group('outer', transform(10, 20), [path('independent', transform(5, 0)), path('ordinary', transform(2, 0))]),
    path('outside', transform(2, 3)),
  ]);
  let rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 20, y: 0 });
  rig = createRigBone(rig, 'b', null, { x: 50, y: 0 }, { x: 70, y: 0 });
  const bindings = new Map([
    ['outer', capture(artwork, rig, 'outer', 'a')],
    ['independent', capture(artwork, rig, 'independent', 'b')],
  ]);
  const frame = evaluateAnimationPreview(artwork, rig, bindings, EMPTY_WEIGHTED_BINDINGS, clip([
    bone('a', 'x', 10), bone('b', 'y', 7), art('outer', 'x', 30), art('outer', 'opacity', 0.3),
    art('independent', 'x', 8), art('independent', 'opacity', 0.4), art('outside', 'x', 9),
  ]), 0);
  near(frame.artwork.get('outer')!.world, transform(40, 20));
  near(frame.artwork.get('ordinary')!.world, transform(42, 20));
  near(frame.artwork.get('independent')!.world, transform(38, 27));
  near(multiply(frame.artwork.get('outer')!.world, frame.artwork.get('independent')!.transform), transform(38, 27));
  near(frame.artwork.get('outside')!.world, transform(9, 3));
  assert.equal(frame.artwork.get('outer')!.opacity, 0.3);
  assert.equal(frame.artwork.get('independent')!.opacity, 0.4, 'compositing opacity remains local');
  assert.equal(frame.artwork.get('ordinary')!.opacity, 0.8);
});

test('weighted contours receive group and own TRS after skinning and agree with local rendering and mesh', () => {
  const leaf = path('weighted', transform(3, 4));
  const outer = group('outer', transform(10, 20), [leaf]);
  const artwork = scene([outer]);
  const rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 50, y: 0 });
  const bindings = new Map([['outer', capture(artwork, rig, 'outer', 'a')]]);
  const rest = evaluateRigid(artwork, rig, bindings, 'setup');
  const binding = createWeightedBinding(leaf, rest.world(leaf.id), rig, 5);
  const weighted = new Map([[leaf.id, binding]]);
  const sourceSnapshot = JSON.stringify({ artwork, rig, binding });
  const frame = evaluateAnimationPreview(artwork, rig, bindings, weighted, clip([
    bone('a', 'x', 12), bone('a', 'rotation', 0.2), art('outer', 'rotation', 0.4),
    art('outer', 'opacity', 0.25), art(leaf.id, 'x', 8), art(leaf.id, 'scaleY', 1.5), art(leaf.id, 'opacity', 0.35),
  ]), 0);
  const base = evaluateRigid(artwork, frame.rig, bindings, 'pose');
  const groupDelta = multiply(inverse(outer.transform), transform(10, 20, 0.4));
  const parentWarp = multiply(multiply(base.world('outer'), groupDelta), inverse(base.world('outer')));
  const leafDelta = multiply(inverse(leaf.transform), transform(8, 4, 0, 1, 1.5));
  const warp = multiply(multiply(multiply(parentWarp, base.world(leaf.id)), leafDelta), inverse(base.world(leaf.id)));
  const skinned = evaluateWeighted(binding, frame.rig, 'pose');
  const actual = frame.weighted.get(leaf.id)!;
  const local = frame.weightedLocal.get(leaf.id)!;
  for (let part = 0; part < actual.parts.length; part++) {
    assert.deepEqual(actual.parts[part]!.triangles, skinned.parts[part]!.triangles);
    for (let ring = 0; ring < actual.parts[part]!.contours.length; ring++) {
      actual.parts[part]!.contours[ring]!.forEach((point, index) => {
        nearPoint(point, transformPoint(warp, skinned.parts[part]!.contours[ring]![index]!));
        nearPoint(point, transformPoint(frame.artwork.get(leaf.id)!.world, local.parts[part]!.contours[ring]![index]!));
      });
    }
  }
  assert.equal(frame.artwork.get('outer')!.opacity, 0.25);
  assert.equal(frame.artwork.get(leaf.id)!.opacity, 0.35);
  assert.equal(actual.parts[0]!.opacity, PAINT.fillOpacity, 'local node opacity is not baked into contours');
  assert.equal(JSON.stringify({ artwork, rig, binding }), sourceSnapshot);
});

test('rest baselines and QR shear survive empty and opacity-only clips regardless of retained Pose', () => {
  const local: Affine = [1.3, 0.4, 0.6, -0.8, 7, 9];
  const boneLocal: Affine = [1.1, 0.3, 0.4, 0.9, 11, 12];
  const artwork = scene([path('art', local)]);
  const restRig = setRigLocal(createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 20, y: 0 }), 'a', boneLocal, 'setup');
  const rig = setRigLocal(restRig, 'a', transform(99, 88, 1), 'pose');
  const frame = evaluateAnimationPreview(artwork, rig, EMPTY_BINDINGS, EMPTY_WEIGHTED_BINDINGS, clip(), 1);
  assert.equal(frame.rig.bones, rig.bones);
  assert.equal(frame.rig.pose.a, rig.bones[0]!.restLocal, 'no lossy rest TRS reconstruction');
  assert.equal(frame.artwork.get('art')!.transform, local);
  near(frame.artwork.get('art')!.world, local);
  const faded = evaluateAnimationPreview(artwork, rig, EMPTY_BINDINGS, EMPTY_WEIGHTED_BINDINGS,
    clip([art('art', 'opacity', 0.2)]), 1);
  assert.equal(faded.artwork.get('art')!.transform, local);
  assert.equal(faded.rig.pose.a, rig.bones[0]!.restLocal);
  const changed = evaluateAnimationPreview(artwork, rig, EMPTY_BINDINGS, EMPTY_WEIGHTED_BINDINGS,
    clip([bone('a', 'x', 15), art('art', 'x', 20)]), 1);
  near(changed.rig.pose.a!, [boneLocal[0], boneLocal[1], boneLocal[2], boneLocal[3], 15, 12]);
  near(changed.artwork.get('art')!.transform, [local[0], local[1], local[2], local[3], 20, 9]);
});

test('scrubbing is absolute, looping is shared with step10, and snapshots stay unchanged', () => {
  const artwork = scene([path('art', transform(4, 5))]);
  const rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 20, y: 0 });
  const animation = clip([
    { target: 'artwork', id: 'art', property: 'x', keys: [{ time: 0, value: 4 }, { time: 2, value: 24 }] },
    { target: 'bone', id: 'a', property: 'rotation', keys: [{ time: 0, value: 0 }, { time: 2, value: 1 }] },
  ]);
  const source = JSON.stringify({ artwork, rig, animation });
  const evaluate = (seconds: number, loop = false) =>
    evaluateAnimationPreview(artwork, rig, EMPTY_BINDINGS, EMPTY_WEIGHTED_BINDINGS, animation, seconds, loop);
  const early = evaluate(0.5);
  const snapshot = JSON.stringify({ pose: early.rig.pose, art: [...early.artwork] });
  evaluate(2); evaluate(0); evaluate(1.7);
  const replay = evaluate(0.5);
  near(early.artwork.get('art')!.world, transform(9, 5));
  near(replay.artwork.get('art')!.world, early.artwork.get('art')!.world);
  near(evaluate(2.5, true).rig.pose.a!, early.rig.pose.a!);
  near(evaluate(-1.5, true).artwork.get('art')!.world, early.artwork.get('art')!.world);
  assert.equal(evaluate(2, false).time, 2);
  assert.equal(evaluate(2, true).time, 0);
  assert.equal(JSON.stringify({ pose: early.rig.pose, art: [...early.artwork] }), snapshot);
  assert.equal(JSON.stringify({ artwork, rig, animation }), source);
});

test('stage authoring inverts the authoritative rigid and weighted artwork preview transport', () => {
  const leaf = path('weighted', transform(3, 4));
  const artwork = scene([group('outer', transform(10, 20), [leaf]), path('rigid', transform(90, 50))]);
  const rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 50, y: 0 });
  const bindings = new Map([['rigid', capture(artwork, rig, 'rigid', 'a')]]);
  const rest = evaluateRigid(artwork, rig, bindings, 'setup');
  const weighted = new Map([[leaf.id, createWeightedBinding(leaf, rest.world(leaf.id), rig, 5)]]);
  const source = clip([bone('a', 'rotation', 0.3), art('outer', 'rotation', 0.2)]);
  const before = evaluateAnimationPreview(artwork, rig, bindings, weighted, source, 1);
  const delta = transform(8, -4, 0.15, 1.2, 1.2);
  const keyed = stageArtworkKeys(artwork, rig, bindings, weighted, source, 1, ['weighted', 'rigid'], delta);
  const after = evaluateAnimationPreview(artwork, rig, bindings, weighted, keyed, 1);
  for (const id of ['weighted', 'rigid']) near(after.artwork.get(id)!.world, multiply(delta, before.artwork.get(id)!.world));
  const expected = before.weighted.get('weighted')!.parts[0]!.contours[0]!;
  const actual = after.weighted.get('weighted')!.parts[0]!.contours[0]!;
  expected.forEach((point, index) => nearPoint(actual[index]!, transformPoint(delta, point)));
  assert.equal(artwork.root.children[0]!.transform[4], 10);
  assert.deepEqual(rig.pose.a, rig.bones[0]!.restLocal);
});

test('Animate transports gradient triangle fields and fill/stroke layers through the same shared world/local maps', () => {
  const leaf: PathNode = { ...path('material', transform(8, 6, .1, 1.3, .7)),
    paint: { ...PAINT, fill: 'url(#g)', stroke: 'url(#g)', strokeWidth: 3, strokeOpacity: .4 },
    commands: parsePath('M0 0 C8 -4 15 -4 20 0 L20 10 Q10 15 0 10 Z') };
  const artwork: SvgScene = { ...scene([group('outer', transform(20, 30, .2), [leaf])]), linearGradients: [{
    id: 'g', sourceId: 'source-gradient', units: 'userSpaceOnUse', transform: [1,.2,-.3,1,2,-1],
    x1: { value: 0, unit: 'number' }, y1: { value: 0, unit: 'number' },
    x2: { value: 10, unit: 'percent' }, y2: { value: 5, unit: 'percent' },
    stops: [{ offset: 0, color: 'red', opacity: .25 }, { offset: 1, color: 'blue', opacity: .8 }],
  }] };
  const rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 80, y: 0 });
  const world = evaluateRigid(artwork, rig, EMPTY_BINDINGS, 'setup').world(leaf.id);
  const binding = createWeightedBinding(leaf, world, rig, 2, artwork), weighted = new Map([[leaf.id,binding]]);
  const original = JSON.stringify({ artwork, rig, binding });
  const source = clip([bone('a','rotation',.3),art('outer','rotation',.45),art(leaf.id,'x',19),art(leaf.id,'scaleY',1.2),art(leaf.id,'opacity',.35)]);
  const frame = evaluateAnimationPreview(artwork,rig,EMPTY_BINDINGS,weighted,source,.75);
  const skinned = evaluateWeighted(binding,frame.rig,'pose');
  const actual = frame.weighted.get(leaf.id)!, local = frame.weightedLocal.get(leaf.id)!;
  const baseWorld = evaluateRigid(artwork,frame.rig,EMPTY_BINDINGS,'pose').world(leaf.id);
  assert.deepEqual(actual.parts.map(part => part.layer), ['fill','stroke']);
  for (let p = 0; p < actual.parts.length; p++) {
    const output = actual.parts[p]!, rendered = local.parts[p]!, base = skinned.parts[p]!;
    assert.deepEqual(output.gradient!.stops, binding.parts[p]!.gradient!.stops);
    assert.equal(output.opacity,binding.parts[p]!.opacity);
    near(rendered.gradient!.transform,multiply(inverse(baseWorld),base.gradient!.transform));
    for (let t = 0; t < output.gradient!.patches.length; t++) {
      const patch = output.gradient!.patches[t]!, localPatch = rendered.gradient!.patches[t]!;
      near(multiply(frame.artwork.get(leaf.id)!.world,localPatch.transform),patch.transform);
      assert.deepEqual(patch.indices,base.gradient!.patches[t]!.indices);
    }
  }
  assert.equal(frame.artwork.get(leaf.id)!.opacity,.35);
  assert.equal(JSON.stringify({ artwork, rig, binding }),original);
});
