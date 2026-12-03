import assert from 'node:assert/strict';
import { test } from 'node:test';
import { multiply, transformPoint } from '../src/math/affine.ts';
import { assertSimpleShape, capsuleOutline, containsPoint, interiorPoint, samplePolygon } from '../src/geometry/contours.ts';
import { serializePath, animatedSvg } from '../src/geometry/svg.ts';
import { createProofScene, evaluateProof, proofFrames, PROOF_WIDTH, PROOF_HEIGHT, QUALITY } from '../src/proof/scene.ts';

for (const quality of ['draft','fine'] as const) {
  test(quality+': rest contour samples reproduce nested artwork and stroke outlines',() => {
    const scene = createProofScene(quality);
    const evaluated = evaluateProof(scene,0);
    for (let s = 0;s < scene.shapes.length;s++) {
      const shape = scene.shapes[s]!;
      const world = multiply(shape.skeletonToWorld,shape.artworkToSkeleton);
      for (let r = 0;r < shape.contours.length;r++) {
        for (let p = 0;p < shape.contours[r]!.length;p++) {
          const expected = transformPoint(world,shape.contours[r]![p]!.point);
          const actual = evaluated[s]!.contours[r]![p]!;
          assert.ok(Math.hypot(expected.x-actual.x,expected.y-actual.y) < 1e-9);
        }
      }
    }
  });
  test(quality+': full motion retains sample correspondence, open hole and nonfolding stroke',() => {
    const scene = createProofScene(quality);
    const frames = proofFrames(scene);
    const reference = frames[0]!.map(shape => serializePath(shape.contours).replace(/[^MLZ]/g,''));
    for (const frame of [...frames,evaluateProof(scene,100)]) {
      for (let s = 0;s < frame.length;s++) {
        assert.equal(serializePath(frame[s]!.contours).replace(/[^MLZ]/g,''),reference[s]);
        assertSimpleShape(frame[s]!);
        for (const ring of frame[s]!.contours) for (const p of ring) {
          assert.ok(p.x >= 0 && p.y >= 0 && p.x < PROOF_WIDTH && p.y < PROOF_HEIGHT,'Entire motion must fit the proof viewport');
        }
      }
      const hole = frame[0]!.contours[1]!;
      const center = interiorPoint(hole);
      assert.ok(containsPoint(frame[0]!.contours[0]!,center));
      assert.ok(containsPoint(hole,center));
    }
    assert.deepEqual(frames[0],frames.at(-1));
    const svg = animatedSvg(frames,PROOF_WIDTH,PROOF_HEIGHT,2);
    assert.doesNotMatch(svg,/<script|href=|url\(|<!DOCTYPE|<!ENTITY/i);
  });
}

test('stroke outline round-cap approximation has an explicit, quality-dependent rest error',() => {
  for (const [quality,limit] of [['draft',0.27],['fine',0.017]] as const) {
    const settings = QUALITY[quality];
    const outline = capsuleOutline(150,14,settings.arcSegments,settings.spacing);
    const bound = 14*(1-Math.cos(Math.PI/(2*settings.arcSegments)));
    assert.ok(bound < limit);
    for (let i = 0;i < outline.length;i++) {
      const a = outline[i]!,b = outline[(i+1)%outline.length]!;
      const p = {x:(a.x+b.x)/2,y:(a.y+b.y)/2};
      if (p.x > 150) assert.ok(Math.abs(Math.hypot(p.x-150,p.y)-14) <= bound+1e-9);
      else if (p.x < 0) assert.ok(Math.abs(Math.hypot(p.x,p.y)-14) <= bound+1e-9);
      else assert.ok(Math.abs(Math.abs(p.y)-14) < 1e-9);
    }
  }
});

test('invalid topology fails rather than producing a misleading renderer/export disagreement',() => {
  const shape = (contours: readonly (readonly {x:number;y:number}[])[]) => ({id:'bad',fill:'#123456',contours});
  const square = [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}];
  assert.throws(() => assertSimpleShape(shape([[{x:0,y:0},{x:10,y:10},{x:0,y:10},{x:10,y:0}]])),/folds/);
  assert.throws(() => assertSimpleShape(shape([square,[{x:20,y:20},{x:22,y:20},{x:20,y:22}]])),/escaped/);
  assert.throws(() => samplePolygon(square,0),/spacing/);
  assert.throws(() => evaluateProof(createProofScene('fine'),NaN),/bend/);
});

test('a concave contour probe stays inside when its vertex average is outside',() => {
  const ring = [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:7,y:10},{x:7,y:3},{x:3,y:3},{x:3,y:10},{x:0,y:10}];
  assert.equal(containsPoint(ring,{x:5,y:5.75}),false);
  assert.equal(containsPoint(ring,interiorPoint(ring)),true);
});
