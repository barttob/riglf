import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDENTITY, inverse, multiply, transform, transformPoint } from '../src/math/affine.ts';
import type { Point } from '../src/math/affine.ts';
import { createSkeleton, forwardKinematics } from '../src/rig/skeleton.ts';
import { skinningPalette, skinPoint } from '../src/rig/skinning.ts';

function near(actual: Point, expected: Point) {
  assert.ok(Math.abs(actual.x-expected.x) < 1e-9, 'x=' + actual.x);
  assert.ok(Math.abs(actual.y-expected.y) < 1e-9, 'y=' + actual.y);
}

function arm() {
  return createSkeleton([
    {id:'upper',name:'Upper arm',parent:null,length:80,restLocal:IDENTITY},
    {id:'forearm',name:'Forearm',parent:0,length:70,restLocal:transform(80,0)},
  ]);
}

test('nested SVG transforms apply child first and invert back to local', () => {
  // Matches fixtures/nested-hole.svg: translate * rotate * scale.
  const nested = multiply(transform(30,20), transform(0,0,Math.PI/12,1.5,0.75));
  const p = transformPoint(nested,{x:40,y:20});
  near(p,{x:30+60*Math.cos(Math.PI/12)-15*Math.sin(Math.PI/12),
    y:20+60*Math.sin(Math.PI/12)+15*Math.cos(Math.PI/12)});
  near(transformPoint(inverse(nested),p),{x:40,y:20});
});

test('parent rotation and translation propagate to child joint and endpoint', () => {
  const world = forwardKinematics(arm(),[transform(10,20,Math.PI/2),transform(80,0)]);
  near(transformPoint(world[1]!,{x:0,y:0}),{x:10,y:100});
  near(transformPoint(world[1]!,{x:70,y:0}),{x:10,y:170});
});

test('90-degree elbow has a known weighted numerical bend', () => {
  const rig = arm();
  const posed = forwardKinematics(rig,[IDENTITY,transform(80,0,Math.PI/2)]);
  const palette = skinningPalette(rig,posed,IDENTITY,IDENTITY);
  near(skinPoint({x:100,y:0},[{bone:0,weight:0.25},{bone:1,weight:0.75}],palette),{x:85,y:15});
  near(skinPoint({x:150,y:0},[{bone:1,weight:1}],palette),{x:80,y:70});
  near(skinPoint({x:80,y:0},[{bone:0,weight:0.5},{bone:1,weight:0.5}],palette),{x:80,y:0});
});

test('rest skinning preserves artwork under distinct artwork, skeleton and world spaces', () => {
  const rig = createSkeleton([
    {id:'root',name:'Root',parent:null,length:80,restLocal:transform(12,-5,0.3,1.2,0.8)},
    {id:'child',name:'Child',parent:0,length:70,restLocal:transform(80,0,-0.5)},
  ]);
  const art = multiply(transform(30,20),transform(0,0,Math.PI/12,1.5,0.75));
  const stage = transform(-40,50,-0.2,2,2);
  const palette = skinningPalette(rig,forwardKinematics(rig),art,stage);
  for (const point of [{x:0,y:0},{x:30,y:30},{x:70,y:70},{x:100,y:100}]) {
    near(skinPoint(point,[{bone:0,weight:0.4},{bone:1,weight:0.6}],palette),
      transformPoint(multiply(stage,art),point));
  }
});

test('posing does not overwrite rest data and reset reproduces the original', () => {
  const rig = arm();
  forwardKinematics(rig,[transform(3,5,0.4),transform(80,0,1.2)]);
  const palette = skinningPalette(rig,forwardKinematics(rig),IDENTITY,IDENTITY);
  near(skinPoint({x:120,y:7},[{bone:1,weight:1}],palette),{x:120,y:7});
  assert.deepEqual(rig.bones[1]!.restLocal,transform(80,0));
});

test('invalid hierarchy, singular binds and invalid influences fail explicitly', () => {
  const root = {id:'root',name:'Root',parent:null,length:1,restLocal:IDENTITY};
  assert.throws(() => createSkeleton([{...root,parent:0}]),/parent-first/);
  assert.throws(() => createSkeleton([root,root]),/unique/);
  assert.throws(() => createSkeleton([{...root,restLocal:transform(0,0,0,0,1)}]),/singular/);
  const palette = [IDENTITY];
  assert.throws(() => skinPoint({x:1,y:2},[],palette),/one to four/);
  assert.throws(() => skinPoint({x:1,y:2},[{bone:1,weight:1}],palette),/unknown bone/);
  assert.throws(() => skinPoint({x:1,y:2},[{bone:0,weight:0.5}],palette),/sum to one/);
  assert.throws(() => skinPoint({x:1,y:2},[{bone:0,weight:-1}],palette),/nonnegative/);
  assert.throws(() => forwardKinematics(arm(),[IDENTITY]),/one local matrix/);
});
