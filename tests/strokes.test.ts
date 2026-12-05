import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containsPoint } from '../src/geometry/contours.ts';
import { assertDisjointParts, MAX_CONTOUR_RINGS, MAX_CONTOUR_SAMPLES, MAX_DEFORMATION_COMMANDS, samplePathGeometry, triangulateContours } from '../src/geometry/deformation.ts';
import type { SampledGeometry, SampledPart } from '../src/geometry/deformation.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, transform, transformPoint } from '../src/math/affine.ts';
import type { Point } from '../src/math/affine.ts';
import { createRigBone, EMPTY_RIG, resetRigPose, setRigLocal } from '../src/rig/authoring.ts';
import { createWeightedBinding, evaluateWeighted, rebindWeightedRest } from '../src/rig/weighted.ts';
import type { PaintStyle, PathNode } from '../src/scene/types.ts';

const PAINT: PaintStyle = {
  fill: null, stroke: '#4070c0', fillOpacity: 1, strokeOpacity: 0.35, fillRule: 'nonzero',
  strokeWidth: 10, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
};
function path(d: string, paint: Partial<PaintStyle> = {}): PathNode {
  return { id: 'stroke', sourceId: null, name: 'Stroke', kind: 'path', sourceKind: 'path',
    transform: IDENTITY, opacity: 0.8, visible: true, locked: false, clipPath: null,
    commands: parsePath(d), paint: { ...PAINT, ...paint } };
}
function geometry(d: string, paint: Partial<PaintStyle> = {}, spacing = 3): SampledGeometry {
  return samplePathGeometry(path(d, paint), spacing);
}
function area(parts: readonly SampledPart[]): number {
  let result = 0;
  for (const part of parts) {
    const vertices = part.contours.flat(), triangles = triangulateContours(part.contours);
    for (let i = 0; i < triangles.length; i += 3) {
      const a = vertices[triangles[i]!]!, b = vertices[triangles[i + 1]!]!, c = vertices[triangles[i + 2]!]!;
      result += Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
    }
  }
  return result;
}
function ink(parts: readonly SampledPart[], x: number, y: number): boolean {
  return parts.some(part => containsPoint(part.contours[0]!, { x, y })
    && !part.contours.some((ring, index) => index > 0 && containsPoint(ring, { x, y })));
}
function bounds(parts: readonly SampledPart[]): readonly [number, number, number, number] {
  const points = parts.flatMap(part => part.contours.flat());
  return [Math.min(...points.map(p => p.x)), Math.min(...points.map(p => p.y)), Math.max(...points.map(p => p.x)), Math.max(...points.map(p => p.y))];
}
function near(actual: number, expected: number, tolerance = 1e-5): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} should be within ${tolerance} of ${expected}`);
}
function nearPoint(actual: Point, expected: Point): void {
  near(actual.x, expected.x, 1e-8); near(actual.y, expected.y, 1e-8);
}

test('corner primitives match SVG bevel, round and miter geometry, including the miter-limit fallback', () => {
  const d = 'M20 20 L60 20 L60 60';
  const bevel = geometry(d, { strokeWidth: 20, lineJoin: 'bevel' });
  const round = geometry(d, { strokeWidth: 20, lineJoin: 'round' });
  const miter = geometry(d, { strokeWidth: 20, lineJoin: 'miter' });
  near(area(bevel.parts), 1550);
  near(area(miter.parts), 1600);
  near(area(round.parts), 1500 + Math.PI * 100 / 4, 3);
  assert.equal(ink(miter.parts, 68, 12), true);
  assert.equal(ink(bevel.parts, 68, 12), false);
  assert.equal(ink(round.parts, 68, 12), false);
  assert.equal(ink(round.parts, 66, 14), true);
  assert.equal(ink(bevel.parts, 66, 14), false, 'SVG bevel is a straight chord, not Clipper jtSquare');
  const limited = geometry(d, { strokeWidth: 20, lineJoin: 'miter', miterLimit: 1.41 });
  const allowed = geometry(d, { strokeWidth: 20, lineJoin: 'miter', miterLimit: 1.42 });
  near(area(limited.parts), area(bevel.parts));
  near(area(allowed.parts), area(miter.parts));
  const sharp = 'M0 0 L40 0 L0 7';
  assert.ok(bounds(geometry(sharp, { miterLimit: 20 }).parts)[2] > 90);
  assert.ok(bounds(geometry(sharp, { miterLimit: 4 }).parts)[2] < 42);
});

test('open cornered strokes honor butt, square and round cap extents and areas', () => {
  const d = 'M10 20 L50 20 L50 60';
  const butt = geometry(d, { lineJoin: 'bevel', lineCap: 'butt' });
  const square = geometry(d, { lineJoin: 'bevel', lineCap: 'square' });
  const round = geometry(d, { lineJoin: 'bevel', lineCap: 'round' });
  near(bounds(butt.parts)[0], 10); near(bounds(butt.parts)[3], 60);
  near(bounds(square.parts)[0], 5); near(bounds(square.parts)[3], 65);
  near(bounds(round.parts)[0], 5, 0.25); near(bounds(round.parts)[3], 65, 0.25);
  near(area(square.parts) - area(butt.parts), 100);
  near(area(round.parts) - area(butt.parts), Math.PI * 25, 3);
});

test('curved caps and command joins use the true endpoint tangent, not a subdivision chord', () => {
  for (const d of ['M0 0 Q0 80 80 80', 'M0 0 C0 0 0 80 80 80', 'M0 0 A80 80 0 0 0 80 80']) {
    const butt = geometry(d, { strokeWidth: 20, lineCap: 'butt' });
    const square = geometry(d, { strokeWidth: 20, lineCap: 'square' });
    const round = geometry(d, { strokeWidth: 20, lineCap: 'round' });
    near(bounds(butt.parts)[1], 0); near(bounds(butt.parts)[2], 80);
    near(bounds(square.parts)[1], -10); near(bounds(square.parts)[2], 90);
    near(bounds(round.parts)[1], -10, 0.25); near(bounds(round.parts)[2], 90, 0.25);
  }
  const d = 'M0 0 Q40 0 40 40 L80 40';
  const limited = geometry(d, { strokeWidth: 20, lineJoin: 'miter', miterLimit: 1.41 });
  const allowed = geometry(d, { strokeWidth: 20, lineJoin: 'miter', miterLimit: 1.42 });
  assert.equal(ink(limited.parts, 32, 48), false);
  assert.equal(ink(allowed.parts, 32, 48), true);
});

test('tiny curved centerlines still sweep a visible wide butt stroke rather than flattening to no ink', () => {
  const tiny = geometry('M0 0 Q0 .1 .1 .1');
  assert.ok(tiny.parts.length > 0);
  assert.equal(ink(tiny.parts, -2, 2), true);
  const loop = geometry('M0 0 C.1 .1 -.1 .1 0 0');
  assert.ok(loop.parts.length > 0);
  assert.ok(area(loop.parts) > 1);
});

test('closed M L Z and A stroke loops retain actual holes, independent of caps', () => {
  const d = 'M0 0 H40 V40 H0 Z';
  const butt = geometry(d), square = geometry(d, { lineCap: 'square' });
  assert.equal(butt.parts.length, 1); assert.equal(butt.parts[0]!.contours.length, 2);
  near(area(butt.parts), 1600);
  assert.deepEqual(butt, square, 'closed strokes have joins but no caps');
  assert.equal(ink(butt.parts, 20, 20), false);
  assert.equal(ink(butt.parts, 1, 20), true);
  const circle = geometry('M50 0 A50 50 0 1 1 -50 0 A50 50 0 1 1 50 0 Z', { lineJoin: 'round' });
  assert.equal(circle.parts.length, 1, 'adjoining round join wedges must stay connected to the stroked loop');
  assert.equal(circle.parts[0]!.contours.length, 2);
  assert.equal(ink(circle.parts, 0, 0), false);
  assert.equal(ink(circle.parts, 49, 0), true);
  near(area(circle.parts), 1000 * Math.PI, 35);
});

test('real Scribble arm and curved fill/stroke retain connected native paint regions', () => {
  const arm = geometry('M-35 -7 C-76 -27 -100 12 -117 44 Q-133 66 -151 47',
    { strokeWidth: 12, lineCap: 'round', lineJoin: 'round' }, 6);
  assert.equal(arm.parts.length, 1);
  assert.equal(arm.parts[0]!.contours.length, 1);
  assertDisjointParts(arm.parts);
  const painted = geometry('M0 0 C8 -4 15 -4 20 0 L20 10 Q10 15 0 10 Z',
    { fill: '#f08020', strokeWidth: 3 }, 1);
  assert.deepEqual(painted.parts.map(part => part.layer), ['fill', 'stroke']);
  assert.equal(painted.parts[1]!.contours.length, 2);
  assertDisjointParts(painted.parts);
});

test('crossings, duplicate subpaths and backtracking are one composited translucent stroke paint', () => {
  const crossed = geometry('M-30 0 L30 0 M0 -30 L0 30');
  assert.equal(crossed.parts.length, 1);
  assert.equal(crossed.parts[0]!.opacity, 0.35);
  assert.equal(crossed.parts[0]!.layer, 'stroke');
  near(area(crossed.parts), 1100);
  assert.equal(ink(crossed.parts, 0, 0), true);
  const single = geometry('M0 0 L80 0', { lineCap: 'round', lineJoin: 'round' });
  const duplicate = geometry('M0 0 L80 0 M80 0 L0 0', { lineCap: 'round', lineJoin: 'round' });
  const reversal = geometry('M0 0 L80 0 L40 0', { lineCap: 'round', lineJoin: 'round' });
  assert.equal(duplicate.parts.length, 1); assert.equal(reversal.parts.length, 1);
  near(area(duplicate.parts), 800 + Math.PI * 25, 3);
  near(area(reversal.parts), area(duplicate.parts), 1e-4);
  const a = bounds(single.parts), b = bounds(reversal.parts);
  a.forEach((value, index) => near(value, b[index]!, 0.25));
  const loop = geometry('M0 0 L40 40 L0 40 L40 0', { strokeWidth: 6, lineJoin: 'round' });
  assert.equal(loop.parts.length, 1);
  assert.ok(loop.parts[0]!.contours.length > 1, 'self-overlap union exposes the enclosed gap as a hole');
  assert.equal(ink(loop.parts, 20, 32), false);
});

test('disjoint multi-subpath strokes remain separately triangulatable in one stroke layer', () => {
  const result = geometry('M0 0 L40 0 M80 0 L120 0', { lineCap: 'round' });
  assert.equal(result.parts.length, 2);
  assert.ok(result.parts.every(part => part.layer === 'stroke' && part.opacity === 0.35));
  near(area(result.parts), 800 + 2 * Math.PI * 25, 5);
  assertDisjointParts(result.parts);
});

test('open curved fills use SVG implicit closure and may overlap their independently painted stroke', () => {
  const d = 'M0 0 Q50 -40 100 0';
  const fillAndStroke = geometry(d, { fill: '#f08020' });
  const strokeOnly = geometry(d);
  const explicit = geometry(`${d} Z`, { fill: '#f08020', stroke: null });
  assert.deepEqual(fillAndStroke.parts.map(part => part.layer), ['fill', 'stroke']);
  assert.equal(strokeOnly.parts.length, 1); assert.equal(strokeOnly.parts[0]!.layer, 'stroke');
  near(area(fillAndStroke.parts.filter(part => part.layer === 'fill')), area(explicit.parts));
  assertDisjointParts(fillAndStroke.parts);
  const overlapping = [fillAndStroke.parts[0]!, { ...fillAndStroke.parts[0]!, layer: 'stroke' as const }];
  assert.doesNotThrow(() => assertDisjointParts(overlapping));
  assert.throws(() => assertDisjointParts(overlapping.map(part => ({ ...part, layer: 'fill' as const }))), /overlap|fold/);
  const { layer: _legacyLayer, ...legacy } = fillAndStroke.parts[0]!;
  assert.throws(() => assertDisjointParts([legacy, fillAndStroke.parts[0]!]), /overlap|fold/, 'old absent layers mean fill');
});

test('fill and stroke local gradient paint references pass through geometry without substitution', () => {
  const result = geometry('M0 0 Q50 -40 100 0', { fill: 'url(#fill-gradient)', stroke: 'url(#stroke-gradient)' });
  assert.deepEqual(result.parts.map(part => [part.layer, part.fill]), [['fill', 'url(#fill-gradient)'], ['stroke', 'url(#stroke-gradient)']]);
});

test('C Q A stroke samples stay fixed through weighted affine poses, reset and rest rebind', () => {
  const artwork = path('M0 30 C20 -10 40 -10 60 30 Q80 70 100 30 A25 20 20 0 1 145 40', { lineCap: 'round', lineJoin: 'round' });
  const authored = structuredClone(artwork.commands);
  let rig = createRigBone(EMPTY_RIG, 'bone', null, { x: 0, y: 0 }, { x: 160, y: 0 });
  const binding = createWeightedBinding(artwork, IDENTITY, rig, 3);
  assert.ok(binding.parts.every(part => part.layer === 'stroke'));
  const rest = evaluateWeighted(binding, rig, 'setup');
  const finer = createWeightedBinding(artwork, IDENTITY, rig, 1.5);
  const counts = [binding, finer].map(value => value.parts.reduce((sum, part) => sum + part.contours.reduce((n, ring) => n + ring.length, 0), 0));
  assert.ok(counts[1]! > counts[0]!, 'finer spacing adds actual stroke samples');
  for (const part of rest.parts) for (const ring of part.contours) for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    assert.ok(Math.hypot(b.x - a.x, b.y - a.y) <= 3 + 1e-8);
  }
  const delta = transform(12, 9, Math.PI / 5);
  rig = setRigLocal(rig, 'bone', delta, 'pose');
  const posed = evaluateWeighted(binding, rig, 'pose');
  assert.deepEqual(posed.parts.map(part => part.contours.map(ring => ring.length)), rest.parts.map(part => part.contours.map(ring => ring.length)));
  posed.parts.forEach((part, p) => {
    assert.ok(part.triangles.length > 0);
    part.contours.forEach((ring, r) => ring.forEach((point, v) => nearPoint(point, transformPoint(delta, rest.parts[p]!.contours[r]![v]!))));
  });
  const reset = evaluateWeighted(binding, resetRigPose(rig), 'pose');
  reset.parts.forEach((part, p) => part.contours.forEach((ring, r) => ring.forEach((point, v) => nearPoint(point, rest.parts[p]!.contours[r]![v]!))));
  const reboundRig = setRigLocal(rig, 'bone', transform(20, 10, Math.PI / 10), 'setup');
  const rebound = rebindWeightedRest(rig, reboundRig, new Map([[artwork.id, binding]])).get(artwork.id)!;
  assert.deepEqual(rebound.parts, binding.parts, 'rebinding updates inverse binds, not rest outline samples or weights');
  for (const part of binding.parts) for (const ring of part.contours) for (const sample of ring) {
    assert.ok(sample.influences.length > 0 && sample.influences.length <= 4);
    near(sample.influences.reduce((sum, influence) => sum + influence.weight, 0), 1);
  }
  assert.deepEqual(artwork.commands, authored, 'stroke expansion never rewrites authored curves');
});

test('zero-length open strokes honor cap geometry without nonfinite cusp/reversal work', () => {
  const square = geometry('M5 7 L5 7', { lineCap: 'square' });
  const round = geometry('M5 7 L5 7', { lineCap: 'round' });
  near(area(square.parts), 100);
  near(area(round.parts), Math.PI * 25, 3);
  near(area(geometry('M5 7 Z', { lineCap: 'round' }).parts), area(round.parts));
  assert.throws(() => geometry('M5 7', { lineCap: 'round' }), /no visible/, 'moveto alone is not stroked');
  assert.throws(() => geometry('M5 7 L5 7'), /no visible/);
  const cusp = geometry('M0 0 C80 0 80 0 0 0', { lineCap: 'round', lineJoin: 'round' });
  assert.equal(cusp.parts.length, 1);
  assert.ok(cusp.parts.flatMap(part => part.contours.flat()).every(p => Number.isFinite(p.x) && Number.isFinite(p.y)));
});

test('stroke flattening, command, ring, sample and union intermediate budgets fail actionably', () => {
  const tooManyCommands = path('M0 0 L1 0');
  assert.throws(() => samplePathGeometry({ ...tooManyCommands, commands: Array.from({ length: MAX_DEFORMATION_COMMANDS + 1 }, () => ({ type: 'M' as const, x: 0, y: 0 })) }, 3), /2048 commands/);
  const subpaths = Array.from({ length: MAX_CONTOUR_RINGS + 1 }, (_, i) => `M${i * 20} 0 l10 0`).join(' ');
  assert.throws(() => geometry(subpaths), /64 subpaths/);
  assert.throws(() => geometry('M0 0 Q50 60 100 0', {}, 0.01), /intermediate samples budget/, 'reject excessive work before vector union');
  assert.throws(() => geometry('M0 0 L1e300 0 L0 1'), /budget|finite|range/);
  assert.throws(() => geometry('M0 0 C1e300 1e300 -1e300 -1e300 10 0'), /bounded|samples|finite/);
  assert.throws(() => geometry('M0 0 Q50 60 100 0', { strokeWidth: 1e300, lineCap: 'round' }), Error);
  const reversals = `M0 0 ${Array.from({ length: 900 }, (_, i) => `L${i % 2 ? 0 : 1} 0`).join(' ')}`;
  assert.throws(() => geometry(reversals, { strokeWidth: 200, lineJoin: 'round', lineCap: 'round' }, 10), /vector-union (budget|limit)/);
  const accepted = geometry('M0 0 C20 60 80 -60 100 0', { lineCap: 'round', lineJoin: 'round' });
  assert.ok(accepted.parts.reduce((sum, part) => sum + part.contours.reduce((n, ring) => n + ring.length, 0), 0) <= MAX_CONTOUR_SAMPLES);
});
