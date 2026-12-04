import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformPoint } from '../src/math/affine.ts';
import { parsePath, pathData, type PathCommand } from '../src/import/path.ts';
import { normalizeShape } from '../src/import/shapes.ts';
import { parseLength, parseNumberList, parseTransform } from '../src/import/transforms.ts';

test('path normalization preserves relative subpaths, implicit lineto, and the closepoint', () => {
  assert.deepEqual(parsePath('m10 20 5-5 h10 v5 l-2 3 z l1 2 m20 0 1 1'), [
    { type: 'M', x: 10, y: 20 },
    { type: 'L', x: 15, y: 15 },
    { type: 'L', x: 25, y: 15 },
    { type: 'L', x: 25, y: 20 },
    { type: 'L', x: 23, y: 23 },
    { type: 'Z' },
    { type: 'L', x: 11, y: 22 },
    { type: 'M', x: 31, y: 22 },
    { type: 'L', x: 32, y: 23 },
  ]);
  assert.deepEqual(parsePath('M.5.6 1e1-2E-1 H12 13 V4 5'), [
    { type: 'M', x: 0.5, y: 0.6 },
    { type: 'L', x: 10, y: -0.2 },
    { type: 'L', x: 12, y: -0.2 },
    { type: 'L', x: 13, y: -0.2 },
    { type: 'L', x: 13, y: 4 },
    { type: 'L', x: 13, y: 5 },
  ]);
});

test('cubic and quadratic smooth controls reflect only the preceding compatible curve', () => {
  assert.deepEqual(parsePath('M10 10 c1 2 3 4 5 6 s2 3 4 5 1 2 3 4 q1 2 3 4 t5 6 7 8 L0 0 S1 2 3 4 T5 6'), [
    { type: 'M', x: 10, y: 10 },
    { type: 'C', x1: 11, y1: 12, x2: 13, y2: 14, x: 15, y: 16 },
    { type: 'C', x1: 17, y1: 18, x2: 17, y2: 19, x: 19, y: 21 },
    { type: 'C', x1: 21, y1: 23, x2: 20, y2: 23, x: 22, y: 25 },
    { type: 'Q', x1: 23, y1: 27, x: 25, y: 29 },
    { type: 'Q', x1: 27, y1: 31, x: 30, y: 35 },
    { type: 'Q', x1: 33, y1: 39, x: 37, y: 43 },
    { type: 'L', x: 0, y: 0 },
    { type: 'C', x1: 0, y1: 0, x2: 1, y2: 2, x: 3, y: 4 },
    { type: 'Q', x1: 3, y1: 4, x: 5, y: 6 },
  ]);
  assert.deepEqual(parsePath('M2 3 Q4 5 6 7 Z T8 9').at(-1), { type: 'Q', x1: 2, y1: 3, x: 8, y: 9 });
  assert.deepEqual(parsePath('M0 0 C1 2 3 4 5 6 S7 8 9 10 Q11 12 13 14 T15 16').at(-1), {
    type: 'Q', x1: 15, y1: 16, x: 15, y: 16,
  });
});

test('arcs retain radii, rotation, flags, and relative endpoints including compact flags', () => {
  assert.deepEqual(parsePath('M10 20 a5 6 45 0110-2 7 8 -30 10-5 3 A0 4 0 0 1 2 3'), [
    { type: 'M', x: 10, y: 20 },
    { type: 'A', rx: 5, ry: 6, rotation: 45, largeArc: false, sweep: true, x: 20, y: 18 },
    { type: 'A', rx: 7, ry: 8, rotation: -30, largeArc: true, sweep: false, x: 15, y: 21 },
    { type: 'A', rx: 0, ry: 4, rotation: 0, largeArc: false, sweep: true, x: 2, y: 3 },
  ]);
  assert.deepEqual(parsePath('M0 0 A1 2 3 01.5.6').at(-1), {
    type: 'A', rx: 1, ry: 2, rotation: 3, largeArc: false, sweep: true, x: 0.5, y: 0.6,
  });
});

test('malformed paths fail instead of truncating or silently repairing geometry', () => {
  for (const d of [
    'L1 2', 'Z', 'M', 'M0', 'M,0 0', ',M0 0', 'M0 0,', 'M0,,0',
    'M0 0 L', 'M0 0 1', 'M0 0 Z1 2', 'M0 0 X1 2', 'M0 0 trailing',
    'MNaN 0', 'MInfinity 0', 'M1e309 0', 'M1e 0', 'M0 0\u00a0L1 1',
    'M0 0 C1 2 3 4 5', 'M0 0 Q1 2 3', 'M0 0 S1 2 3',
    'M0 0 A-1 2 0 0 0 3 4', 'M0 0 A1 -2 0 0 0 3 4',
    'M0 0 A1 2 0 2 0 3 4', 'M0 0 A1 2 0 0 -1 3 4',
    'M0 0 A1 2 0 0.0 1 3 4', 'M0 0 A1 2 0 0 1 3',
    'M1e308 0 l1e308 0',
  ]) assert.throws(() => parsePath(d), Error, d);
  assert.deepEqual(parsePath(' \t\r\n'), []);
});

test('path serialization is canonical, finite, and round-trips every normalized command', () => {
  const commands = parsePath('m-0 0 l1e-8 2 c1 2 3 4 5 6 q7 8 9 10 a2 3 40 1 0 4 5 z');
  const serialized = pathData(commands);
  assert.equal(serialized, 'M 0 0 L 1e-8 2 C 1.00000001 4 3.00000001 6 5.00000001 8 Q 12.00000001 16 14.00000001 18 A 2 3 40 1 0 18.00000001 23 Z');
  assert.deepEqual(parsePath(serialized), commands);
  assert.match(serialized, /^[MLCQAZ0-9eE+.\- ]+$/);
  assert.equal(pathData([]), '');
  assert.throws(() => pathData([{ type: 'M', x: Infinity, y: 0 }]), /finite/);
  assert.throws(() => pathData([{ type: 'A', rx: -1, ry: 2, rotation: 0, largeArc: false, sweep: true, x: 0, y: 0 }]), /radii/);
});

test('geometry parsers bound input and command/list counts', () => {
  assert.throws(() => parsePath(' '.repeat(1_000_001)), /exceeds/);
  assert.throws(() => parsePath('M0 0' + 'L0 0'.repeat(100_000)), /commands/);
  assert.throws(() => parseNumberList('0 '.repeat(200_001)), /values/);
  assert.throws(() => parseTransform('scale(1) '.repeat(10_001)), /transforms/);
});

test('absolute lengths convert supported physical units at 96dpi', () => {
  for (const raw of ['96', '96px', '1in', '2.54cm', '25.4mm', '101.6q', '72pt', '6pc']) {
    assert.ok(Math.abs(parseLength(raw) - 96) < 1e-12, raw);
  }
  assert.equal(parseLength(' \t-2.5e1PX\r\n'), -25);
  assert.equal(parseLength('.5'), 0.5);
  for (const raw of ['', ' ', '1%', '1em', '1rem', '1vw', '1 px', '1px!', '1e', 'NaN', 'Infinity', '1e309', '1e308in']) {
    assert.throws(() => parseLength(raw), Error, raw);
  }
});

test('number lists consume all input and reject malformed separators', () => {
  assert.deepEqual(parseNumberList(' 1,-2 .3 4e2 +5E-1 '), [1, -2, 0.3, 400, 0.5]);
  assert.deepEqual(parseNumberList('1-2.3.4'), [1, -2.3, 0.4]);
  assert.deepEqual(parseNumberList(' \r\n'), []);
  for (const raw of [',1', '1,', '1,,2', '1, ,2', '1 2oops', '1px', 'NaN', '1e309', '1\u00a02']) {
    assert.throws(() => parseNumberList(raw), Error, raw);
  }
});

test('transform lists use SVG parent-times-local order and all supported function defaults', () => {
  assert.deepEqual(parseTransform(''), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseTransform('translate(10 20) scale(2,3)'), [2, 0, 0, 3, 10, 20]);
  assert.deepEqual(transformPoint(parseTransform('translate(10 20),scale(2 3)'), { x: 1, y: 2 }), { x: 12, y: 26 });
  assert.deepEqual(parseTransform('matrix(1,2,3,4,5,6)'), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseTransform('translate(2) scale(3)'), [3, 0, 0, 3, 2, 0]);
  const pivot = transformPoint(parseTransform('rotate(90 10 20)'), { x: 11, y: 20 });
  assert.ok(Math.abs(pivot.x - 10) < 1e-12 && Math.abs(pivot.y - 21) < 1e-12);
  const originRotation = transformPoint(parseTransform('rotate(-90)'), { x: 2, y: 0 });
  assert.ok(Math.abs(originRotation.x) < 1e-12 && Math.abs(originRotation.y + 2) < 1e-12);
  const skew = transformPoint(parseTransform('skewX(45) skewY(45)'), { x: 1, y: 2 });
  assert.ok(Math.abs(skew.x - 4) < 1e-12 && Math.abs(skew.y - 3) < 1e-12);
  assert.ok(parseTransform('rotate(1e308)').every(Number.isFinite));
});

test('transform lists reject invalid syntax, argument counts, units, and overflow', () => {
  for (const raw of [
    'translate()', 'translate(1 2 3)', 'translate(1,)', 'translate(1,,2)',
    'scale()', 'scale(1 2 3)', 'rotate(1 2)', 'rotate(1 2 3 4)',
    'matrix(1 2 3 4 5)', 'matrix(1 2 3 4 5 6 7)', 'skewX(1 2)', 'skewY()',
    'translate(1px)', 'translate(1%)', 'translate(1e309)', 'translate(1',
    'translate((1))', 'translate(1))', 'translate(1) garbage',
    'translate(1)scale(2)', ',scale(1)', 'scale(1),', 'scale(1),,scale(2)',
    'Scale(2)', 'perspective(2)', 'scale(1e308) scale(1e308)',
  ]) assert.throws(() => parseTransform(raw), Error, raw);
});

test('primitives normalize to equivalent paths with local SVG default geometry', () => {
  const cases: readonly [string, Readonly<Record<string, string>>, string][] = [
    ['path', { d: 'm1 2h3v4z' }, 'M1 2L4 2L4 6Z'],
    ['rect', { x: '1', y: '2', width: '3', height: '4' }, 'M1 2L4 2L4 6L1 6Z'],
    ['circle', { cx: '10', cy: '20', r: '5' }, 'M15 20A5 5 0 0 1 5 20A5 5 0 0 1 15 20Z'],
    ['ellipse', { cx: '10', cy: '20', rx: '5', ry: '3' }, 'M15 20A5 3 0 0 1 5 20A5 3 0 0 1 15 20Z'],
    ['line', { x1: '1', y1: '2', x2: '3', y2: '4' }, 'M1 2L3 4'],
    ['polygon', { points: '0,0 10,0 10,10 0,10' }, 'M0 0L10 0L10 10L0 10Z'],
    ['polyline', { points: '0,0 10,0 10,10' }, 'M0 0L10 0L10 10'],
    ['line', {}, 'M0 0L0 0'],
    ['rect', { width: '1in', height: '1in' }, 'M0 0L96 0L96 96L0 96Z'],
  ];
  for (const [tag, attrs, d] of cases) assert.deepEqual(normalizeShape(tag, attrs), parsePath(d), tag);
  for (const tag of ['path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline']) assert.deepEqual(normalizeShape(tag, {}), [], tag);
});

test('rounded rectangles mirror omitted radii, clamp each axis, and respect explicit zero', () => {
  const expected = parsePath('M3 2L9 2A2 2 0 0 1 11 4L11 6A2 2 0 0 1 9 8L3 8A2 2 0 0 1 1 6L1 4A2 2 0 0 1 3 2Z');
  assert.deepEqual(normalizeShape('rect', { x: '1', y: '2', width: '10', height: '6', rx: '2' }), expected);
  assert.deepEqual(normalizeShape('rect', { x: '1', y: '2', width: '10', height: '6', ry: '2' }), expected);
  const clamped = normalizeShape('rect', { width: '10', height: '6', rx: '100', ry: '20' });
  assert.deepEqual(clamped, parsePath('M5 0L5 0A5 3 0 0 1 10 3L10 3A5 3 0 0 1 5 6L5 6A5 3 0 0 1 0 3L0 3A5 3 0 0 1 5 0Z'));
  assert.deepEqual(normalizeShape('rect', { width: '10', height: '6', rx: '2', ry: '0' }), parsePath('M0 0L10 0L10 6L0 6Z'));
});

test('ellipses with one omitted radius use the other, matching SVG 2 auto', () => {
  const circle = normalizeShape('circle', { cx: '5', cy: '6', r: '3' });
  assert.ok(circle.length > 0);
  assert.deepEqual(normalizeShape('ellipse', { cx: '5', cy: '6', rx: '3' }), circle);
  assert.deepEqual(normalizeShape('ellipse', { cx: '5', cy: '6', ry: '3' }), circle);
});

test('zero-area primitives vanish without discarding potentially visible zero-length strokes', () => {
  assert.deepEqual(normalizeShape('rect', { width: '0', height: '5' }), []);
  assert.deepEqual(normalizeShape('circle', { r: '0' }), []);
  assert.deepEqual(normalizeShape('ellipse', { rx: '2', ry: '0' }), []);
  assert.deepEqual(normalizeShape('line', { x1: '3', y1: '4', x2: '3', y2: '4' }), parsePath('M3 4L3 4'));
  assert.deepEqual(normalizeShape('polyline', { points: '3 4 3 4' }), parsePath('M3 4L3 4'));
  assert.deepEqual(normalizeShape('polygon', { points: '3 4' }), parsePath('M3 4Z'));
});

test('shape geometry rejects negative sizes, incomplete points, unsupported units, and numeric overflow', () => {
  for (const [tag, attrs] of [
    ['rect', { width: '-1', height: '2' }], ['rect', { width: '2', height: '-1' }],
    ['rect', { rx: '-1' }], ['rect', { ry: '-1' }], ['circle', { r: '-1' }],
    ['ellipse', { rx: '-1' }], ['ellipse', { ry: '-1' }],
    ['polygon', { points: '1 2 3' }], ['polyline', { points: '1 2,' }],
    ['polyline', { points: '1 2 NaN 3' }], ['line', { x1: '50%' }],
    ['circle', { r: 'Infinity' }], ['rect', { width: '' }],
    ['rect', { x: '1e308', width: '1e308', height: '1' }],
    ['circle', { cy: '1e308', r: '1e308' }], ['text', {}],
  ] as const) assert.throws(() => normalizeShape(tag, attrs), Error, tag + JSON.stringify(attrs));
});

test('normalization preserves opposite subpath winding and explicit closure', () => {
  const outer = normalizeShape('polygon', { points: '0 0 10 0 10 10 0 10' });
  const hole = normalizeShape('polygon', { points: '2 2 2 8 8 8 8 2' });
  const signedArea = (commands: readonly PathCommand[]) => {
    const points = commands.filter(command => command.type === 'M' || command.type === 'L');
    let area = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!, b = points[(i + 1) % points.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    return area / 2;
  };
  assert.equal(signedArea(outer), 100);
  assert.equal(signedArea(hole), -36);
  const combined = [...outer, ...hole];
  assert.deepEqual(parsePath(pathData(combined)), combined);
  assert.equal(combined.filter(command => command.type === 'Z').length, 2);
});
