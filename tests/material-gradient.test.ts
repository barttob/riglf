import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureMaterialGradient, gradientPatches, pathGeometryBounds, type MaterialGradient } from '../src/geometry/material-gradient.ts';
import { IDENTITY, inverse, multiply, transform, transformPoint, type Affine, type Point } from '../src/math/affine.ts';
import type { PathNode, SvgScene } from '../src/scene/types.ts';

function near(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}
const gradient: MaterialGradient = {
  id: 'gradient-0', x1: 0, y1: 0, x2: 2, y2: 0, transform: IDENTITY,
  stops: [{ offset: 0, color: '#f00', opacity: 0.3 }, { offset: 1, color: '#00f', opacity: 0.8 }],
};

test('current pose triangles preserve material coordinates even when their rest vertices were collinear', () => {
  const rest = [[{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 1 }, { x: 0, y: 1 }]];
  const posed = [[{ x: 0, y: 0 }, { x: 1, y: -0.5 }, { x: 2, y: 0 }, { x: 2, y: 1 }, { x: 0, y: 1 }]];
  const triangles = [0, 1, 2, 0, 2, 4, 2, 3, 4];
  for (const patch of gradientPatches(gradient, rest, posed, triangles)) {
    const toMaterial = inverse(patch.transform);
    for (const index of patch.indices) near(transformPoint(toMaterial, posed[0]![index]!).x, rest[0]![index]!.x / 2);
  }
});

test('material scalar survives nonuniform/sheared bind frames and later artwork transforms', () => {
  const frame = multiply(transform(40, 70, 0.3, 2, 0.8), [1, 0.2, 0.3, 1, 0, 0]);
  const material: MaterialGradient = { ...gradient, x2: 100, y2: 80, transform: frame };
  const source = [{ x: 10, y: 20 }, { x: 90, y: 25 }, { x: 20, y: 75 }];
  const rest = [source.map(point => transformPoint(frame, point))];
  const posed = [[{ x: 30, y: 40 }, { x: 100, y: 90 }, { x: 20, y: 130 }]];
  const delta: Affine = [1.2, 0.1, 0.4, 0.7, -200, 300];
  for (const moved of [false, true]) {
    const paint = moved ? { ...material, transform: multiply(delta, frame) } : material;
    const map = (rings: readonly (readonly Point[])[]) => moved ? rings.map(ring => ring.map(point => transformPoint(delta, point))) : rings;
    const points = map(posed);
    const patch = gradientPatches(paint, map(rest), points, [0, 1, 2])[0]!;
    const toMaterial = inverse(patch.transform);
    source.forEach((point, index) => near(transformPoint(toMaterial, points[0]![index]!).x, (point.x * 100 + point.y * 80) / 16400));
  }
});

test('zero-length gradients use the final stop and collapsed rest scalar planes stay constant', () => {
  const points = [[{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 0, y: 2 }]];
  const zero = gradientPatches({ ...gradient, x2: 0 }, points, points, [0, 1, 2])[0]!;
  assert.equal(zero.constant, 1);
  const rest = [[{ x: 1, y: 0 }, { x: 1, y: 1 }, { x: 1, y: 2 }]];
  assert.equal(gradientPatches(gradient, rest, points, [0, 1, 2])[0]!.constant, 0.5);
});

test('object-bounds paint uses exact curve geometry, excluding control hull and stroke width', () => {
  const node: PathNode = {
    id: 'curve', sourceId: null, name: 'Curve', kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, clipPath: null,
    paint: { fill: 'url(#gradient-0)', stroke: '#000', fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
      strokeWidth: 40, lineCap: 'round', lineJoin: 'round', miterLimit: 4, dashArray: [], dashOffset: 0 },
    commands: [{ type: 'M', x: 0, y: 0 }, { type: 'C', x1: 0, y1: 100, x2: 100, y2: 100, x: 100, y: 0 }, { type: 'Z' }],
  };
  const scene: SvgScene = { width: 200, height: 200, viewBox: { minX: 0, minY: 0, width: 200, height: 200 },
    preserveAspectRatio: 'none', title: '', description: '', clipPaths: [],
    root: { id: 'root', sourceId: null, name: 'Root', kind: 'group', transform: IDENTITY,
      opacity: 1, visible: true, locked: false, paint: node.paint, clipPath: null, children: [node] },
    linearGradients: [{ id: 'gradient-0', sourceId: 'original', units: 'objectBoundingBox', transform: IDENTITY,
      x1: { value: 0, unit: 'percent' }, y1: { value: 0, unit: 'percent' },
      x2: { value: 100, unit: 'percent' }, y2: { value: 100, unit: 'percent' }, stops: gradient.stops }],
  };
  assert.deepEqual(pathGeometryBounds(node.commands), { x: 0, y: 0, width: 100, height: 75 });
  const world: Affine = [2, 0.5, 0.25, 3, 40, 60];
  const material = captureMaterialGradient(node.paint.fill!, node, world, scene)!;
  assert.deepEqual(material.transform, multiply(world, [100, 0, 0, 75, 0, 0]));
  const root = Math.sqrt(50), extent = Math.sqrt(250);
  const bounds = pathGeometryBounds([{ type: 'M', x: root, y: root },
    { type: 'A', rx: 10, ry: 20, rotation: 45, largeArc: false, sweep: true, x: -root, y: -root },
    { type: 'A', rx: 10, ry: 20, rotation: 45, largeArc: false, sweep: true, x: root, y: root }, { type: 'Z' }]);
  near(bounds.x, -extent); near(bounds.y, -extent); near(bounds.width, 2 * extent); near(bounds.height, 2 * extent);
});
