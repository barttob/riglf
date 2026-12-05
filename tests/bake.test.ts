import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armAssetJson, armProject } from '../scripts/arm-asset.ts';
import { bakeAnimatedSvg, bakePosterSvg, bakeSampleTimes } from '../src/export/bake.ts';
import { smoothPath } from '../src/geometry/svg.ts';
import { multiply, transform, type Affine } from '../src/math/affine.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';
import { createWeightedBinding } from '../src/rig/weighted.ts';
import type { PathNode } from '../src/scene/types.ts';

const asset = decodeRuntimeAsset(armAssetJson());
const numbers = (text: string) => text.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
const letters = (d: string) => d.replace(/[^A-Za-z]/g, '');
function attribute(element: string, name: string): string {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(element)![1]!;
}

test('sample times are uniform, end exactly on the duration and reject bad rates', () => {
  assert.equal(bakeSampleTimes(2, 30).length, 61);
  assert.deepEqual(bakeSampleTimes(1.01, 10).slice(-2), [1, 1.01]);
  assert.deepEqual(bakeSampleTimes(0.01, 30), [0, 0.01]);
  assert.throws(() => bakeSampleTimes(2, 0), /Samples per second/);
});

test('deforming outlines keep one command topology and match the shared evaluator at every sample', () => {
  const svg = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30 });
  const times = bakeSampleTimes(2, 30);
  const element = /<animate attributeName="d"[^>]*>/.exec(svg)![0];
  const values = attribute(element, 'values').split(';');
  assert.equal(values.length, times.length);
  assert.equal(attribute(element, 'keyTimes').split(';').length, times.length);
  assert.ok(values.every(v => letters(v) === letters(values[0]!)), 'compatible path samples');
  assert.match(element, /repeatCount="indefinite"/);
  const rest = asset.artboards[0]!.weightedBindings[0]!.parts[0]!.contours.map(ring => ring.map(s => s.point));
  for (const [i, t] of times.entries()) {
    const reference = numbers(smoothPath(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', t).weightedLocal.get('node-1')!.parts[0]!.contours, rest));
    const baked = numbers(values[i]!);
    assert.equal(baked.length, reference.length);
    assert.ok(baked.every((v, k) => Math.abs(v - reference[k]!) <= 5e-4), `sample ${t}`);
  }
});

test('rigid art stays a transform animation that recomposes to the evaluated matrix at every sample', () => {
  const svg = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, loop: false });
  const hand = /<path[^>]*fill="url\(#riglf-0\)"[^>]*>(.*?)<\/path>/.exec(svg)!;
  assert.doesNotMatch(hand[1]!, /attributeName="d"/, 'no per-sample path data for rigid art');
  const component = (type: string) => attribute(new RegExp(`<animateTransform[^>]*type="${type}"[^>]*>`).exec(hand[1]!)![0], 'values').split(';').map(numbers);
  const [translate, rotate, scale, skew] = ['translate', 'rotate', 'scale', 'skewX'].map(component) as [number[][], number[][], number[][], number[][]];
  assert.match(hand[1]!, /fill="freeze"/);
  for (const [i, t] of bakeSampleTimes(2, 30).entries()) {
    const deg = Math.PI / 180;
    const m: Affine = multiply(multiply(transform(translate[i]![0]!, translate[i]![1]!, rotate[i]![0]! * deg, scale[i]![0]!, scale[i]![1]!),
      [1, 0, 0, 1, 0, 0]), [1, 0, Math.tan(skew[i]![0]! * deg), 1, 0, 0]);
    const expected = evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', t).artwork.get('node-2')!.transform;
    assert.ok(m.every((v, k) => Math.abs(v - expected[k]!) < 2e-3), `t=${t}: ${m} vs ${expected}`);
  }
  // The final sample is the play-once end pose (Bend returns to rest at 2 s).
  assert.equal(rotate.at(-1)![0], 0);
});

test('documents are self-contained with prefixed internal IDs, and posters are static frames', () => {
  const svg = bakeAnimatedSvg(asset, { clip: 'Raise', idPrefix: 'arm2' });
  assert.doesNotMatch(svg, /<script|href|https?:(?!\/\/www\.w3\.org\/2000\/svg)|<image|<foreignObject|<style/);
  for (const [, id] of svg.matchAll(/\sid="([^"]*)"/g)) assert.match(id!, /^arm2-\d+$/);
  for (const [, ref] of svg.matchAll(/url\(#([^)]*)\)/g)) assert.ok(svg.includes(`id="${ref}"`), `dangling ${ref}`);
  const poster = bakePosterSvg(asset, { clip: 'Bend', time: 1 });
  assert.doesNotMatch(poster, /<animate/);
  const bent = smoothPath(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 1).weightedLocal.get('node-1')!.parts[0]!.contours,
    asset.artboards[0]!.weightedBindings[0]!.parts[0]!.contours.map(r => r.map(s => s.point)));
  assert.deepEqual(numbers(/<g><path fill="#d9825b"[^>]*d="([^"]*)"/.exec(poster)![1]!).map(v => v.toFixed(2)), numbers(bent).map(v => Number(v.toFixed(3)).toFixed(2)));
  assert.doesNotMatch(bakePosterSvg(asset), /<animate/);
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Missing' }), /Unknown clip Missing; available: Bend, Raise/);
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Bend', idPrefix: 'a"b' }), /ID prefix/);
});

test('weighted material gradients follow the mesh through an animated gradient frame', () => {
  const project = armProject(), board = project.artboards[0]!, doc = board.document;
  const arm = doc.scene.root.children[1] as PathNode, painted: PathNode = { ...arm, paint: { ...arm.paint, fill: 'url(#gradient-0)' } };
  const scene = { ...doc.scene, root: { ...doc.scene.root, children: [doc.scene.root.children[0]!, painted, doc.scene.root.children[2]!] } };
  const binding = createWeightedBinding(painted, [1, 0, 0, 1, 0, 0], doc.rig, 8, scene);
  const gradientAsset = compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...doc, scene, weightedBindings: [binding] } }] });
  const svg = bakeAnimatedSvg(gradientAsset, { clip: 'Bend' });
  const material = /<linearGradient id="(riglf-\d+)" gradientUnits="userSpaceOnUse"[^>]*>.*?<\/linearGradient>/.exec(svg)!;
  assert.match(material[0], /attributeName="gradientTransform" type="rotate"/);
  assert.match(svg, new RegExp(`fill="url\\(#${material[1]}\\)" fill-rule="evenodd"`));
});
