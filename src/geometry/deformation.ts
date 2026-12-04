import earcut from 'earcut';
import type { PathCommand } from '../import/path.ts';
import type { Point } from '../math/affine.ts';
import type { PathNode } from '../scene/types.ts';
import { assertSimpleShape, capsuleOutline, containsPoint, samplePolygon } from './contours.ts';

/** All quadratic topology validation is bounded by this per-path sample budget. */
export const MAX_CONTOUR_SAMPLES = 1024;
export const MAX_CONTOUR_RINGS = 64;
export const MAX_DEFORMATION_COMMANDS = 2048;
export interface SampledPart {
  readonly fill: string;
  /** Paint opacity only: the original scene node still owns compositing opacity. */
  readonly opacity: number;
  /** One outer ring followed by holes, without duplicate closing points. */
  readonly contours: readonly (readonly Point[])[];
}
export interface SampledGeometry {
  readonly parts: readonly SampledPart[];
}
export const COARSE_SPACING_WARNING = 'Coarse contour spacing relative to artwork thickness; reduce spacing for smoother bends';

function distance(a: Point, b: Point): number { return Math.hypot(a.x - b.x, a.y - b.y); }
function midpoint(a: Point, b: Point): Point { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}
function area(ring: readonly Point[]): number {
  // Translation before cross products avoids cancellation for far-from-origin artwork.
  const origin = ring[0]!;
  let result = 0;
  for (let i = 1; i + 1 < ring.length; i++) result += cross(origin, ring[i]!, ring[i + 1]!);
  return result / 2;
}
function segmentDistance(p: Point, a: Point, b: Point): number {
  const length = distance(a, b);
  if (!length) return distance(p, a);
  const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
  const along = Math.max(0, Math.min(length, (p.x - a.x) * dx + (p.y - a.y) * dy));
  return Math.hypot(p.x - a.x - along * dx, p.y - a.y - along * dy);
}
function append(points: Point[], point: Point): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Sampled geometry exceeds the finite numeric range');
  if (points.length && distance(points[points.length - 1]!, point) < 1e-10) return;
  if (points.length >= MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
  points.push(point);
}
function cubic(points: Point[], a: Point, b: Point, c: Point, d: Point, tolerance: number, depth = 0): void {
  if (Math.max(segmentDistance(b, a, d), segmentDistance(c, a, d)) <= tolerance) { append(points, d); return; }
  if (depth >= 18) throw new Error('Curve exceeds bounded subdivision depth; simplify the path');
  const ab = midpoint(a, b), bc = midpoint(b, c), cd = midpoint(c, d);
  const abc = midpoint(ab, bc), bcd = midpoint(bc, cd), center = midpoint(abc, bcd);
  cubic(points, a, ab, abc, center, tolerance, depth + 1);
  cubic(points, center, bcd, cd, d, tolerance, depth + 1);
}
function quadratic(points: Point[], a: Point, b: Point, c: Point, tolerance: number, depth = 0): void {
  if (segmentDistance(b, a, c) <= tolerance) { append(points, c); return; }
  if (depth >= 18) throw new Error('Curve exceeds bounded subdivision depth; simplify the path');
  const ab = midpoint(a, b), bc = midpoint(b, c), center = midpoint(ab, bc);
  quadratic(points, a, ab, center, tolerance, depth + 1);
  quadratic(points, center, bc, c, tolerance, depth + 1);
}

/** SVG endpoint-to-center elliptical arc conversion (including radii correction). */
function arc(points: Point[], start: Point, command: Extract<PathCommand, { type: 'A' }>, tolerance: number): void {
  const end = { x: command.x, y: command.y };
  let rx = Math.abs(command.rx), ry = Math.abs(command.ry);
  if (!rx || !ry) { append(points, end); return; }
  if (distance(start, end) < 1e-10) return; // SVG identical endpoints omit the arc.
  const rotation = (command.rotation % 360) * Math.PI / 180;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const dx = (start.x - end.x) / 2, dy = (start.y - end.y) / 2;
  const x = cos * dx + sin * dy, y = -sin * dx + cos * dy;
  const scale = Math.hypot(x / rx, y / ry);
  if (scale > 1) { rx *= scale; ry *= scale; }
  const ux = x / rx, uy = y / ry, square = ux * ux + uy * uy;
  const factor = (command.largeArc === command.sweep ? -1 : 1) * Math.sqrt(Math.max(0, (1 - square) / square));
  const centerX = factor * rx * uy, centerY = -factor * ry * ux;
  const cx = cos * centerX - sin * centerY + (start.x + end.x) / 2;
  const cy = sin * centerX + cos * centerY + (start.y + end.y) / 2;
  const first = Math.atan2((y - centerY) / ry, (x - centerX) / rx);
  const last = Math.atan2((-y - centerY) / ry, (-x - centerX) / rx);
  let sweep = last - first;
  if (command.sweep && sweep < 0) sweep += 2 * Math.PI;
  if (!command.sweep && sweep > 0) sweep -= 2 * Math.PI;
  // Largest radius bounds the ellipse's deviation from each circular chord.
  const step = Math.min(Math.PI / 8, 2 * Math.acos(Math.max(-1, 1 - tolerance / Math.max(rx, ry))));
  const count = Math.ceil(Math.abs(sweep) / step);
  if (!Number.isFinite(count) || count > MAX_CONTOUR_SAMPLES) throw new Error('Arc exceeds the contour sample limit; increase contour spacing');
  for (let i = 1; i < count; i++) {
    const angle = first + sweep * i / count, ex = rx * Math.cos(angle), ey = ry * Math.sin(angle);
    append(points, { x: cx + cos * ex - sin * ey, y: cy + sin * ex + cos * ey });
  }
  append(points, end);
}

function resample(ring: readonly Point[], spacing: number): Point[] {
  let count = 0;
  for (let i = 0; i < ring.length; i++) count += Math.max(1, Math.ceil(distance(ring[i]!, ring[(i + 1) % ring.length]!) / spacing));
  if (!Number.isFinite(count) || count > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
  return samplePolygon(ring, spacing);
}
function filledRings(commands: readonly PathCommand[], spacing: number): Point[][] {
  const rings: Point[][] = [];
  let active: Point[] | undefined;
  const tolerance = Math.min(0.25, spacing / 8);
  const finish = () => {
    if (!active) return;
    if (active.length > 1 && distance(active[0]!, active[active.length - 1]!) < 1e-10) active.pop();
    if (active.length < 3) throw new Error('Filled deformation contours need at least three distinct points');
    rings.push(resample(active, spacing));
    if (rings.length > MAX_CONTOUR_RINGS) throw new Error(`Geometry exceeds ${MAX_CONTOUR_RINGS} subpaths`);
    active = undefined;
  };
  for (const command of commands) {
    if (command.type === 'M') {
      if (active) throw new Error('Weighted filled subpaths must be explicitly closed with Z');
      active = [];
      append(active, { x: command.x, y: command.y });
    } else if (command.type === 'Z') {
      if (!active) throw new Error('Close command has no active contour');
      finish();
    } else {
      if (!active) throw new Error('Weighted filled paths must begin each contour with M');
      const start = active[active.length - 1]!;
      const end = { x: command.x, y: command.y };
      if (command.type === 'L') append(active, end);
      else if (command.type === 'C') cubic(active, start, { x: command.x1, y: command.y1 }, { x: command.x2, y: command.y2 }, end, tolerance);
      else if (command.type === 'Q') quadratic(active, start, { x: command.x1, y: command.y1 }, end, tolerance);
      else arc(active, start, command, tolerance);
    }
  }
  if (active) throw new Error('Weighted filled subpaths must be explicitly closed with Z');
  return rings;
}

function onSegment(a: Point, b: Point, p: Point): boolean {
  return Math.abs(cross(a, b, p)) < 1e-8 && p.x >= Math.min(a.x, b.x) - 1e-8 && p.x <= Math.max(a.x, b.x) + 1e-8
    && p.y >= Math.min(a.y, b.y) - 1e-8 && p.y <= Math.max(a.y, b.y) + 1e-8;
}
function intersects(a: Point, b: Point, c: Point, d: Point): boolean {
  if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.max(c.x, d.x) < Math.min(a.x, b.x)
    || Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.max(c.y, d.y) < Math.min(a.y, b.y)) return false;
  return (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0)
    || onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
}

/** Resolve SVG winding transitions, not simply 'first ring outer'. Islands become separate parts. */
function groupRings(rings: readonly Point[][], rule: 'evenodd' | 'nonzero'): Point[][][] {
  for (const ring of rings) assertSimpleShape({ id: 'rest', fill: '', contours: [ring] });
  for (let r = 0; r < rings.length; r++) for (let s = r + 1; s < rings.length; s++) {
    const first = rings[r]!, second = rings[s]!;
    for (let i = 0; i < first.length; i++) for (let j = 0; j < second.length; j++) {
      if (intersects(first[i]!, first[(i + 1) % first.length]!, second[j]!, second[(j + 1) % second.length]!)) {
        throw new Error('Rest contours touch or intersect; simplify the filled path before binding');
      }
    }
  }
  const areas = rings.map(area);
  if (areas.some(value => !Number.isFinite(value) || Math.abs(value) < 1e-8)) throw new Error('Rest contour has invalid or zero area');
  const parents = rings.map((ring, index) => {
    let parent = -1;
    for (let candidate = 0; candidate < rings.length; candidate++) {
      if (candidate !== index && Math.abs(areas[candidate]!) > Math.abs(areas[index]!)
        && containsPoint(rings[candidate]!, ring[0]!)
        && (parent < 0 || Math.abs(areas[candidate]!) < Math.abs(areas[parent]!))) parent = candidate;
    }
    return parent;
  });
  const result: Point[][][] = [], outers = new Map<number, Point[][]>();
  const order = rings.map((_, index) => index).sort((a, b) => Math.abs(areas[b]!) - Math.abs(areas[a]!) || a - b);
  const winding: number[] = [], owner: number[] = [];
  for (const index of order) {
    const parent = parents[index]!, outside = parent < 0 ? 0 : winding[parent]!;
    const inside = rule === 'evenodd' ? 1 - outside : outside + Math.sign(areas[index]!);
    winding[index] = inside;
    const outer = outside === 0 && inside !== 0, hole = outside !== 0 && inside === 0;
    if (outer) {
      const part = [areas[index]! > 0 ? rings[index]! : [...rings[index]!].reverse()];
      result.push(part); outers.set(index, part); owner[index] = index;
    } else {
      owner[index] = parent < 0 ? -1 : owner[parent]!;
      if (hole) {
        const part = outers.get(owner[index]!);
        if (!part) throw new Error('Could not resolve filled contour nesting');
        part.push(areas[index]! < 0 ? rings[index]! : [...rings[index]!].reverse());
      }
    }
  }
  return result;
}

/** Collinear polylines have one expanded outline if they do not backtrack.
 * Reversals require general join/overlap stroke expansion. */
function straightEndpoints(commands: readonly PathCommand[]): readonly [Point, Point] | null {
  const first = commands[0], last = commands[commands.length - 1];
  if (commands.length < 2 || first?.type !== 'M' || last?.type !== 'L') return null;
  const length = distance(first, last);
  if (!(length > 1e-8) || !Number.isFinite(length)) return null;
  const dx = (last.x - first.x) / length, dy = (last.y - first.y) / length;
  let previous = 0;
  for (let i = 1; i < commands.length; i++) {
    const command = commands[i]!;
    if (command.type !== 'L') return null;
    const x = command.x - first.x, y = command.y - first.y;
    const along = x * dx + y * dy;
    if (Math.abs(x * dy - y * dx) > 1e-8 || along < previous - 1e-8 || along > length + 1e-8) return null;
    previous = along;
  }
  return [first, last];
}

function strokeRing(node: PathNode, spacing: number): Point[] {
  const endpoints = straightEndpoints(node.commands);
  if (!endpoints) {
    throw new Error('Weighted strokes support only straight, non-backtracking M L segments; expand general strokes to filled paths first');
  }
  const [a, b] = endpoints;
  const length = distance(a, b), radius = node.paint.strokeWidth / 2;
  if (!(length > 1e-8) || !Number.isFinite(length) || !(radius > 0) || !Number.isFinite(radius)) throw new Error('Straight stroke dimensions must be finite and positive');
  let outline: Point[];
  if (node.paint.lineCap === 'round') {
    const step = Math.min(Math.PI / 4, 2 * Math.acos(Math.max(-1, 1 - Math.min(0.25, spacing / 8) / radius)));
    const segments = Math.max(2, Math.ceil(Math.PI / step));
    if (!Number.isFinite(segments) || segments * 2 + 2 > MAX_CONTOUR_SAMPLES
      || Math.ceil((2 * length + 2 * Math.PI * radius) / spacing) + segments * 2 + 2 > MAX_CONTOUR_SAMPLES) {
      throw new Error('Stroke outline exceeds the contour sample limit; increase contour spacing');
    }
    outline = capsuleOutline(length, radius, segments, spacing);
  } else {
    const extension = node.paint.lineCap === 'square' ? radius : 0;
    outline = resample([{ x: -extension, y: -radius }, { x: length + extension, y: -radius },
      { x: length + extension, y: radius }, { x: -extension, y: radius }], spacing);
  }
  const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
  return outline.map(point => ({ x: a.x + dx * point.x - dy * point.y, y: a.y + dy * point.x + dx * point.y }));
}

/** Local-space, fixed rest sampling. Curves use <= min(.25, spacing/8) chord error.
 * General strokes, dashes and clipping are rejected rather than silently discarded. */
export function samplePathGeometry(node: PathNode, spacing: number): SampledGeometry {
  if (!Number.isFinite(spacing) || spacing <= 0) throw new Error('Contour spacing must be positive and finite');
  if (node.commands.length > MAX_DEFORMATION_COMMANDS) throw new Error(`Weighted paths are limited to ${MAX_DEFORMATION_COMMANDS} commands`);
  if (node.clipPath !== null) throw new Error('Clipped artwork cannot be weighted; remove or expand the clipping first');
  if (node.paint.fill?.startsWith('url(') || node.paint.stroke?.startsWith('url(')) {
    throw new Error('Gradient-painted artwork cannot be weighted or exported as deformed contours; use rigid binding or replace the gradient with solid paint first');
  }
  for (const command of node.commands) for (const value of Object.values(command)) {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Path coordinates must be finite');
  }
  const paint = node.paint;
  const hasFill = paint.fill !== null && paint.fillOpacity > 0;
  const hasStroke = paint.stroke !== null && paint.strokeOpacity > 0 && paint.strokeWidth > 0;
  if (hasStroke && paint.dashArray.length) throw new Error('Dashed strokes cannot be weighted; expand them to filled paths first');
  const parts: SampledPart[] = [];
  // SVG gives a straight open line no fill area; do not reject its default inherited fill.
  const straight = straightEndpoints(node.commands) !== null;
  if (hasFill && !straight) {
    const rings = filledRings(node.commands, spacing);
    const count = rings.reduce((sum, ring) => sum + ring.length, 0);
    if (count > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
    for (const contours of groupRings(rings, paint.fillRule)) parts.push({ fill: paint.fill!, opacity: paint.fillOpacity, contours });
  }
  if (hasStroke) parts.push({ fill: paint.stroke!, opacity: paint.strokeOpacity, contours: [strokeRing(node, spacing)] });
  if (!parts.length) throw new Error('Selected path has no supported visible filled geometry or straight stroke');
  const count = parts.reduce((sum, part) => sum + part.contours.reduce((total, ring) => total + ring.length, 0), 0);
  if (count > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
  for (const part of parts) assertSimpleShape({ id: node.id, fill: part.fill, contours: part.contours });
  return { parts };
}

/** Minimum width of the convex hull: the thinnest dimension at any orientation, unlike an axis-aligned box. */
export function minimumWidth(points: readonly Point[]): number {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const chain = (input: readonly Point[]): Point[] => {
    const result: Point[] = [];
    for (const point of input) {
      while (result.length >= 2 && cross(result[result.length - 2]!, result[result.length - 1]!, point) <= 0) result.pop();
      result.push(point);
    }
    return result.slice(0, -1);
  };
  const hull = [...chain(sorted), ...chain([...sorted].reverse())];
  if (hull.length < 3) return 0;
  let width = Infinity;
  for (let index = 0; index < hull.length; index++) {
    const a = hull[index]!, b = hull[(index + 1) % hull.length]!, edge = distance(a, b);
    if (edge === 0) continue;
    let far = 0;
    for (const point of hull) far = Math.max(far, Math.abs(cross(a, b, point)) / edge);
    width = Math.min(width, far);
  }
  return width;
}

/** Compare spacing and thickness in the same (artboard) space, so rotation and scale cannot hide coarse sampling. */
export function coarseSpacingWarnings(outerRings: readonly (readonly Point[])[], spacing: number): readonly string[] {
  return outerRings.some(ring => spacing * 2 >= minimumWidth(ring)) ? [COARSE_SPACING_WARNING] : [];
}

/** Separate outer parts may become overlapping under a pose even when each ring stays
 * simple. Islands inside another part's hole remain disjoint filled regions. */
export function assertDisjointParts(parts: readonly SampledPart[]): void {
  for (let first = 0; first < parts.length; first++) for (let second = first + 1; second < parts.length; second++) {
    const a = parts[first]!.contours, b = parts[second]!.contours;
    for (const ring of a) for (const other of b) {
      for (let i = 0; i < ring.length; i++) for (let j = 0; j < other.length; j++) {
        if (intersects(ring[i]!, ring[(i + 1) % ring.length]!, other[j]!, other[(j + 1) % other.length]!)) {
          throw new Error('Deformation folds or overlaps formerly disjoint filled parts; reduce the bend');
        }
      }
    }
    const pointA = a[0]![0]!, pointB = b[0]![0]!;
    if ((containsPoint(b[0]!, pointA) && !b.some((hole, index) => index > 0 && containsPoint(hole, pointA)))
      || (containsPoint(a[0]!, pointB) && !a.some((hole, index) => index > 0 && containsPoint(hole, pointB)))) {
      throw new Error('Deformation overlaps formerly disjoint filled parts; reduce the bend');
    }
  }
}

/** Indices address the concatenated rings. Only call after simple-ring validation. */
export function triangulateContours(contours: readonly (readonly Point[])[]): readonly number[] {
  const coordinates: number[] = [], holes: number[] = [];
  for (let ring = 0; ring < contours.length; ring++) {
    if (ring) holes.push(coordinates.length / 2);
    for (const point of contours[ring]!) coordinates.push(point.x, point.y);
  }
  const triangles = earcut(coordinates, holes, 2);
  if (!triangles.length) throw new Error('Contour geometry could not be triangulated');
  return Object.freeze(triangles);
}
