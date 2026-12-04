import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EvaluatedShape } from '../src/geometry/contours.ts';
import { animatedSvg, serializePath, smoothPath, svgFrame } from '../src/geometry/svg.ts';

const outer = [{x:0,y:0},{x:20,y:0},{x:20,y:20},{x:0,y:20}];
const hole = [{x:5,y:5},{x:15,y:5},{x:15,y:15},{x:5,y:15}];
const shape: EvaluatedShape = {id:'panel',fill:'#12abEF',contours:[outer,hole]};
const moved: EvaluatedShape = {
  ...shape,
  contours: shape.contours.map(contour => contour.map(point => ({x:point.x+2,y:point.y-3}))),
};

function animation(frames: readonly (readonly EvaluatedShape[])[]): string {
  return animatedSvg(frames,520,240,2);
}

test('path serialization uses known points, fixed commands and six decimal rounding', () => {
  assert.equal(serializePath([[{x:1.123456789,y:-0.0000001},{x:2,y:3.5},{x:-4,y:6}]]),
    'M1.123457 0 L2 3.5 L-4 6 Z');
  assert.equal(serializePath([outer,hole]),
    'M0 0 L20 0 L20 20 L0 20 Z M5 5 L15 5 L15 15 L5 15 Z');
});

test('frame is self-contained SVG with solid fills and evenodd holes', () => {
  const svg = svgFrame([shape],520,240);
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.endsWith('</svg>'));
  assert.match(svg,/width="520" height="240" viewBox="0 0 520 240"/);
  assert.match(svg,/fill="#12abEF" fill-rule="evenodd"/);
  assert.ok(svg.includes(`d="${serializePath(shape.contours)}"`));
  assert.doesNotMatch(svg,/<script|<image|<use|href=|url\(|<!DOCTYPE|<!ENTITY/i);
});

test('animation preserves matching topology across all samples and repeats linearly', () => {
  const svg = animation([[shape],[moved],[shape]]);
  const paths = [shape,moved,shape].map(sample => serializePath(sample.contours));
  assert.ok(svg.includes(`values="${paths.join(';')}"`));
  assert.match(svg,/attributeName="d" dur="2s" repeatCount="indefinite" calcMode="linear"/);
  assert.equal((svg.match(/<path /g) ?? []).length,1);
  assert.equal((svg.match(/<animate /g) ?? []).length,1);
  assert.doesNotMatch(svg,/<script|href=|url\(|<!DOCTYPE|<!ENTITY/i);
});

test('every frame is checked for shape IDs, order, fills and contour topology', () => {
  const other = {...shape,id:'other'};
  const mismatches: readonly (readonly EvaluatedShape[])[] = [
    [], [{...shape,id:'changed'}], [{...shape,fill:'#000000'}],
    [{...shape,contours:[outer]}],
    [{...shape,contours:[outer,hole.slice(0,3)]}],
  ];
  for (const mismatch of mismatches) {
    assert.throws(() => animation([[shape],[moved],mismatch]),/match/);
  }
  assert.throws(() => animation([[shape,other],[other,shape]]),/match/);
  assert.throws(() => animation([[shape,shape],[shape,shape]]),/unique/);
});

test('coordinates and contours must be valid in static and later animated frames', () => {
  assert.throws(() => serializePath([]),/contour/);
  assert.throws(() => serializePath([[{x:0,y:0},{x:1,y:1}]]),/3 points/);
  for (const value of [NaN,Infinity,-Infinity]) {
    for (const axis of ['x','y'] as const) {
      const contours = [[{x:0,y:0},{x:1,y:1},{x:2,y:2,[axis]:value}],hole];
      assert.throws(() => serializePath(contours),/finite/);
      assert.throws(() => svgFrame([{...shape,contours}],520,240),/finite/);
      // Same topology as the first frame; malformed coordinates occur only at the end.
      const valid = {...shape,contours:[outer.slice(0,3),hole]};
      assert.throws(() => animation([[valid],[valid],[{...shape,contours}]]),/finite/);
    }
  }
});

test('dimensions, duration and frame count reject invalid values', () => {
  for (const value of [0,-1,NaN,Infinity,-Infinity]) {
    assert.throws(() => svgFrame([shape],value,240),/dimensions/);
    assert.throws(() => svgFrame([shape],520,value),/dimensions/);
    assert.throws(() => animatedSvg([[shape],[shape]],value,240,2),/dimensions/);
    assert.throws(() => animatedSvg([[shape],[shape]],520,value,2),/dimensions/);
    assert.throws(() => animatedSvg([[shape],[shape]],520,240,value),/duration/);
  }
  assert.throws(() => animation([]),/2 frames/);
  assert.throws(() => animation([[shape]]),/2 frames/);
});

test('untrusted IDs are encoded injectively and paint cannot inject markup or references', () => {
  const hostile = '"/><script>alert(1)</script>&\' 雪';
  const svg = svgFrame([{...shape,id:hostile},{...shape,id:'shape-22'}],520,240);
  assert.doesNotMatch(svg,/<script|alert\(|&[^;]*\s|id=""/i);
  const ids = [...svg.matchAll(/id="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size,2);
  assert.ok(ids.every(id => /^shape-[0-9a-f-]+$/.test(id!)));
  for (const fill of ['url(https://example.com/paint)','red','#fff','" onload="alert(1)','<script>']) {
    assert.throws(() => svgFrame([{...shape,fill}],520,240),/solid/);
    assert.throws(() => animation([[shape],[{...shape,fill}]]),/solid/);
  }
  assert.throws(() => svgFrame([{...shape,id:''}],520,240),/nonempty/);
});

test('smoothPath keeps fixed M/C/Z topology, passes through samples, and keeps rest corners sharp', () => {
  const circle = Array.from({length:12},(_,index) => ({x:Math.cos(index*Math.PI/6)*10,y:Math.sin(index*Math.PI/6)*10}));
  const d = smoothPath([circle]);
  assert.equal(d.replace(/[^MCZ]/g,''),'M'+'C'.repeat(12)+'Z');
  const numbers = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  for (let index = 0; index < 12; index++) {
    const end = circle[(index+1)%12]!, at = 2+index*6+4;
    assert.ok(Math.abs(numbers[at]!-end.x) < 1e-6 && Math.abs(numbers[at+1]!-end.y) < 1e-6,'Curve ends on each sample');
  }
  assert.notEqual(numbers[3],circle[0]!.y,'Gentle bends get real handles');
  // Square corners stay sharp even after a deformation that would otherwise round them.
  const bent = outer.map(point => ({x:point.x+point.y*0.3,y:point.y}));
  const square = smoothPath([bent],[outer]).match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  for (let index = 0; index < 4; index++) {
    const p = bent[index]!, q = bent[(index+1)%4]!, at = 2+index*6;
    assert.deepEqual(square.slice(at,at+6),[p.x,p.y,q.x,q.y,q.x,q.y].map(value => Number(value.toFixed(6))));
  }
  assert.throws(() => smoothPath([outer],[hole.slice(0,3)]),/match/);
});
