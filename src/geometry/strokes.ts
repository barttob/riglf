import ClipperLib from 'clipper-lib';
import type { Point } from '../math/affine.ts';
import type { PaintStyle } from '../scene/types.ts';
import { samplePolygon } from './contours.ts';

export interface StrokeSubpath {
  readonly points: readonly Point[];
  /** Authored command endpoints, unlike internal curve subdivision vertices. */
  readonly corners: readonly boolean[];
  /** Exact command endpoint tangents keep curved caps and authored joins oriented correctly. */
  readonly incoming: readonly (Point | undefined)[];
  readonly outgoing: readonly (Point | undefined)[];
  readonly closed: boolean;
}

// Bound vector-union input before invoking Clipper or any quadratic validation.
const MAX_PRIMITIVE_VERTICES = 16384;
const MAX_PRIMITIVES = 4096;

/** Expand segments, exact SVG join primitives and caps, then union the entire paint.
 * In particular Clipper's jtSquare is NOT an SVG bevel and is deliberately unused.
 * All polygons have positive winding, so crossings/retracing never cancel ink. */
export function strokeOutlines(
  subpaths: readonly StrokeSubpath[], paint: PaintStyle, spacing: number, sampleLimit: number, ringLimit: number,
): Point[][][] {
  const radius = paint.strokeWidth / 2, tolerance = Math.min(0.25, spacing / 8);
  if (!(radius > 0) || !Number.isFinite(radius) || !Number.isFinite(paint.miterLimit) || paint.miterLimit < 1) {
    throw new Error('Stroke width and miter limit must be finite and positive (miter limit at least 1)');
  }
  const polygons: Point[][] = [];
  let vertices = 0, work = 0;
  const add = (polygon: Point[]): void => {
    vertices += polygon.length;
    if (vertices > MAX_PRIMITIVE_VERTICES || polygons.length >= MAX_PRIMITIVES) {
      throw new Error('Stroke expansion exceeds the bounded vector-union budget; increase contour spacing or simplify the path');
    }
    if (polygon.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
      throw new Error('Stroke outline exceeds the finite numeric range; reduce artwork coordinates or width');
    }
    const origin = polygon[0]!;
    let area = 0;
    for (let i = 1; i + 1 < polygon.length; i++) {
      const a = polygon[i]!, b = polygon[i + 1]!;
      area += (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
    }
    if (!Number.isFinite(area)) throw new Error('Stroke dimensions exceed the finite numeric range; reduce artwork coordinates or width');
    if (area === 0) return;
    if (area < 0) polygon.reverse();
    polygons.push(polygon);
  };
  const offset = (center: Point, x: number, y: number): Point => ({ x: center.x + x, y: center.y + y });
  const sector = (center: Point, first: number, sweep: number, firstPoint?: Point, lastPoint?: Point) => {
    const step = Math.min(Math.PI / 8, 2 * Math.acos(Math.max(-1, 1 - tolerance / radius)));
    const count = Math.max(1, Math.ceil(Math.abs(sweep) / step));
    if (!Number.isFinite(count) || count + 2 > sampleLimit || vertices + count + 2 > MAX_PRIMITIVE_VERTICES) {
      throw new Error('Round stroke exceeds the contour sample or vector-union limit; increase contour spacing or reduce stroke width');
    }
    const circle = Math.abs(sweep) >= Math.PI * 2 - 1e-12;
    const polygon: Point[] = circle ? [] : [center];
    for (let i = 0; i < (circle ? count : count + 1); i++) {
      const angle = first + sweep * i / count;
      // Reconstructing shared endpoints with atan2/sin/cos can round them to
      // different integer grid cells, detaching an otherwise adjoining wedge.
      polygon.push(i === 0 && firstPoint ? firstPoint : i === count && lastPoint ? lastPoint
        : offset(center, radius * Math.cos(angle), radius * Math.sin(angle)));
    }
    add(polygon);
  };
  for (const subpath of subpaths) {
    const points = subpath.points, count = points.length;
    if (!count) continue;
    if (count === 1) {
      if (paint.lineCap === 'butt') continue;
      const p = points[0]!;
      if (paint.lineCap === 'round') sector(p, 0, Math.PI * 2);
      else add([offset(p, -radius, -radius), offset(p, radius, -radius), offset(p, radius, radius), offset(p, -radius, radius)]);
      continue;
    }
    const segments = subpath.closed ? count : count - 1;
    const directions: Point[] = [];
    for (let i = 0; i < segments; i++) {
      const a = points[i]!, b = points[(i + 1) % count]!;
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      work += Math.ceil(length / spacing);
      if (!Number.isFinite(work) || work > sampleLimit * 8 || !(length > 0)) {
        throw new Error(`Stroke centerline exceeds the ${sampleLimit * 8} intermediate samples budget; increase contour spacing or simplify the path`);
      }
      const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
      directions.push({ x: dx, y: dy });
      const from = subpath.outgoing[i] ?? directions[i]!, to = subpath.incoming[(i + 1) % count] ?? directions[i]!;
      const start = !subpath.closed && i === 0 && paint.lineCap === 'square' ? radius : 0;
      const end = !subpath.closed && i === segments - 1 && paint.lineCap === 'square' ? radius : 0;
      const first = offset(a, -from.x * start, -from.y * start), last = offset(b, to.x * end, to.y * end);
      const firstLeft = offset(first, -from.y * radius, from.x * radius), firstRight = offset(first, from.y * radius, -from.x * radius);
      const lastLeft = offset(last, -to.y * radius, to.x * radius), lastRight = offset(last, to.y * radius, -to.x * radius);
      // Explicit centerline vertices make each half cross-edge identical to its
      // adjoining join/cap edge after integer quantization. Positive triangles
      // also union correctly where a wide curved strip folds on its inner side.
      add([first, last, lastLeft]); add([first, lastLeft, firstLeft]);
      add([first, firstRight, lastRight]); add([first, lastRight, last]);
    }
    for (let i = subpath.closed ? 0 : 1; i < (subpath.closed ? count : count - 1); i++) {
      const center = points[i]!, before = subpath.incoming[i] ?? directions[(i - 1 + segments) % segments]!, after = subpath.outgoing[i] ?? directions[i % segments]!;
      const turn = before.x * after.y - before.y * after.x;
      const dot = Math.max(-1, Math.min(1, before.x * after.x + before.y * after.y));
      // Curve tessellation is smooth, not an authored bevel/miter corner.
      const join = subpath.corners[i] ? paint.lineJoin : 'round';
      if (turn === 0 || (Math.abs(turn) < 1e-12 && dot >= 0)) {
        if (dot < 0 && join === 'round') sector(center, 0, Math.PI * 2);
        continue;
      }
      const side = turn > 0 ? -1 : 1;
      const p = offset(center, -before.y * radius * side, before.x * radius * side);
      const q = offset(center, -after.y * radius * side, after.x * radius * side);
      if (join === 'round') {
        sector(center, Math.atan2(p.y - center.y, p.x - center.x), Math.atan2(turn, dot), p, q);
      } else if (join === 'miter') {
        const halfTurn = Math.atan2(turn, dot) / 2;
        const ratio = 1 / Math.cos(halfTurn), angle = Math.atan2(before.y, before.x) + halfTurn;
        if (ratio <= paint.miterLimit) add([center, p, offset(center, -Math.sin(angle) * side * ratio * radius, Math.cos(angle) * side * ratio * radius), q]);
        else add([center, p, q]); // SVG miter fallback is an exact bevel.
      } else add([center, p, q]);
    }
    if (!subpath.closed && paint.lineCap === 'round') {
      const first = subpath.outgoing[0] ?? directions[0]!, last = subpath.incoming[count - 1] ?? directions[segments - 1]!;
      const start = points[0]!, end = points[count - 1]!;
      sector(start, Math.atan2(first.x, -first.y), Math.PI,
        offset(start, -first.y * radius, first.x * radius), offset(start, first.y * radius, -first.x * radius));
      sector(end, Math.atan2(-last.x, last.y), Math.PI,
        offset(end, last.y * radius, -last.x * radius), offset(end, -last.y * radius, last.x * radius));
    }
  }
  if (!polygons.length) return [];

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const polygon of polygons) for (const p of polygon) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
  }
  const originX = minX / 2 + maxX / 2, originY = minY / 2 + maxY / 2;
  const extent = Math.max(maxX - minX, maxY - minY);
  // Translate first, then quantize well inside Clipper's integer range.
  const scale = Math.min(1e6, 1e12 / extent);
  if (!(scale > 0) || scale * tolerance < 100 || Math.max(Math.abs(originX), Math.abs(originY)) * Number.EPSILON > tolerance / 10) {
    throw new Error('Stroke coordinates exceed reliable vector-union precision; move artwork closer to the origin or reduce its size');
  }
  // Clipper 6.4.2 StrictlySimple splits even shared oblique triangle edges into
  // separate paths. Use its normal union, then validate the resulting rest rings
  // with the same strict contour checks used by every weighted shape.
  const clipper = new ClipperLib.Clipper();
  clipper.AddPaths(polygons.map(polygon => polygon.map(p => ({ X: Math.round((p.x - originX) * scale), Y: Math.round((p.y - originY) * scale) }))), ClipperLib.PolyType.ptSubject, true);
  const tree = new ClipperLib.PolyTree();
  if (!clipper.Execute(ClipperLib.ClipType.ctUnion, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)) {
    throw new Error('Stroke vector union failed; simplify the path or increase contour spacing');
  }
  if (tree.Total() > ringLimit) throw new Error(`Stroke outline exceeds ${ringLimit} rings; simplify the path`);
  let samples = 0;
  const ring = (node: ClipperLib.PolyNode): Point[] => {
    const contour = node.Contour();
    if (contour.length > sampleLimit) throw new Error(`Stroke outline exceeds ${sampleLimit} samples; increase contour spacing`);
    const points = contour.map(p => ({ x: p.X / scale + originX, y: p.Y / scale + originY }));
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!, b = points[(i + 1) % points.length]!;
      samples += Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / spacing));
    }
    if (!Number.isFinite(samples) || samples > sampleLimit) throw new Error(`Stroke outline exceeds ${sampleLimit} samples; increase contour spacing`);
    return samplePolygon(points, spacing);
  };
  const result: Point[][][] = [];
  const visit = (node: ClipperLib.PolyNode) => {
    if (!node.IsHole()) result.push([ring(node), ...node.Childs().filter(child => child.IsHole()).map(ring)]);
    for (const child of node.Childs()) visit(child);
  };
  for (const child of tree.Childs()) visit(child);
  return result;
}
