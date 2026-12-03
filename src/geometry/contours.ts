import { transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { skinPoint, skinningPalette } from '../rig/skinning.ts';
import type { Influence } from '../rig/skinning.ts';
import type { Skeleton } from '../rig/skeleton.ts';

export interface ContourSample {
  readonly point: Point;
  readonly influences: readonly Influence[];
}
export interface BoundShape {
  readonly id: string;
  readonly fill: string;
  readonly contours: readonly (readonly ContourSample[])[];
  readonly artworkToSkeleton: Affine;
  readonly skeletonToWorld: Affine;
}
/** Closed rings without a duplicate endpoint. First ring is outer; remaining rings are holes. */
export interface EvaluatedShape {
  readonly id: string;
  readonly fill: string;
  readonly contours: readonly (readonly Point[])[];
}

/** Fixed rest-space sampling. Never resample a posed contour: point correspondence is the bake contract. */
export function samplePolygon(vertices: readonly Point[], spacing: number): Point[] {
  if (!Number.isFinite(spacing) || spacing <= 0) throw new Error('Contour spacing must be positive');
  if (vertices.length < 3) throw new Error('A closed contour needs at least three vertices');
  const result: Point[] = [];
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i]!, b = vertices[(i+1)%vertices.length]!;
    if (![a.x,a.y,b.x,b.y].every(Number.isFinite)) throw new Error('Contour coordinates must be finite');
    const count = Math.max(1,Math.ceil(Math.hypot(b.x-a.x,b.y-a.y)/spacing));
    for (let j = 0; j < count; j++) {
      const t = j/count;
      result.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t});
    }
  }
  return result;
}

/** Rest outline of a straight, round-capped stroke. General stroke expansion is NOT implemented. */
export function capsuleOutline(length: number, radius: number, arcSegments: number, spacing: number): Point[] {
  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(radius) || radius <= 0
    || !Number.isInteger(arcSegments) || arcSegments < 2) throw new Error('Invalid capsule dimensions or arc quality');
  const vertices: Point[] = [{x:0,y:-radius}];
  for (let i = 0; i <= arcSegments; i++) {
    const angle = -Math.PI/2 + Math.PI*i/arcSegments;
    vertices.push({x:length+radius*Math.cos(angle),y:radius*Math.sin(angle)});
  }
  for (let i = 0; i < arcSegments; i++) {
    const angle = Math.PI/2 + Math.PI*i/arcSegments;
    vertices.push({x:radius*Math.cos(angle),y:radius*Math.sin(angle)});
  }
  return samplePolygon(vertices,spacing);
}

export function bindContours(
  id: string, fill: string, contours: readonly (readonly Point[])[],
  artworkToSkeleton: Affine, skeletonToWorld: Affine,
  influences: (skeletonPoint: Point) => readonly Influence[],
): BoundShape {
  return {id,fill,artworkToSkeleton,skeletonToWorld,contours:contours.map(contour => contour.map(point => ({
    point, influences:influences(transformPoint(artworkToSkeleton,point)),
  })))};
}

export function evaluateContours(shapes: readonly BoundShape[], skeleton: Skeleton, poseWorld: readonly Affine[]): EvaluatedShape[] {
  return shapes.map(shape => {
    const palette = skinningPalette(skeleton,poseWorld,shape.artworkToSkeleton,shape.skeletonToWorld);
    const evaluated = {id:shape.id,fill:shape.fill,contours:shape.contours.map(contour =>
      contour.map(sample => skinPoint(sample.point,sample.influences,palette)))};
    assertSimpleShape(evaluated);
    return evaluated;
  });
}

function cross(a: Point, b: Point, c: Point): number {
  return (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
}
function onSegment(a: Point,b: Point,p: Point): boolean {
  return Math.abs(cross(a,b,p)) < 1e-8 && p.x >= Math.min(a.x,b.x)-1e-8 && p.x <= Math.max(a.x,b.x)+1e-8
    && p.y >= Math.min(a.y,b.y)-1e-8 && p.y <= Math.max(a.y,b.y)+1e-8;
}
function intersects(a: Point,b: Point,c: Point,d: Point): boolean {
  return (cross(a,b,c)*cross(a,b,d) < 0 && cross(c,d,a)*cross(c,d,b) < 0)
    || onSegment(a,b,c) || onSegment(a,b,d) || onSegment(c,d,a) || onSegment(c,d,b);
}
export function containsPoint(contour: readonly Point[], p: Point): boolean {
  let inside = false;
  for (let i = 0,j = contour.length-1;i < contour.length;j = i++) {
    const a = contour[i]!, b = contour[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x) inside = !inside;
  }
  return inside;
}

/** Pick a scanline interior with clearance from edges; vertex averages can lie outside concave rings. */
export function interiorPoint(contour: readonly Point[]): Point {
  let low = Infinity, high = -Infinity;
  for (const p of contour) { low = Math.min(low,p.y); high = Math.max(high,p.y); }
  let best: Point | undefined, clearance = -1;
  for (let scan = 1;scan < 10;scan++) {
    const y = low+(high-low)*scan/10;
    const crossings: number[] = [];
    for (let i = 0;i < contour.length;i++) {
      const a = contour[i]!,b = contour[(i+1)%contour.length]!;
      if ((a.y > y) !== (b.y > y)) crossings.push(a.x+(b.x-a.x)*(y-a.y)/(b.y-a.y));
    }
    crossings.sort((a,b) => a-b);
    for (let i = 0;i+1 < crossings.length;i += 2) {
      const point = {x:(crossings[i]!+crossings[i+1]!)/2,y};
      let distance = Infinity;
      for (let edge = 0;edge < contour.length;edge++) {
        const a = contour[edge]!,b = contour[(edge+1)%contour.length]!;
        const dx = b.x-a.x,dy = b.y-a.y;
        const t = Math.max(0,Math.min(1,((point.x-a.x)*dx+(point.y-a.y)*dy)/(dx*dx+dy*dy)));
        distance = Math.min(distance,(point.x-a.x-t*dx)**2+(point.y-a.y-t*dy)**2);
      }
      if (distance > clearance) { best = point; clearance = distance; }
    }
  }
  if (!best || clearance <= 0) throw new Error('Contour has no measurable interior');
  return best;
}

/** Earcut assumes simple disjoint rings. Fail visibly on folds instead of corrupting the bake.
 * Quadratic validation is acceptable for these small feasibility fixtures, not a production mesh pipeline. */
export function assertSimpleShape(shape: EvaluatedShape): void {
  if (!shape.contours.length) throw new Error('Shape needs an outer contour');
  for (let r = 0;r < shape.contours.length;r++) {
    const ring = shape.contours[r]!;
    if (ring.length < 3 || ring.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) throw new Error('Invalid contour');
    let area = 0;
    for (let i = 0;i < ring.length;i++) {
      const a = ring[i]!, b = ring[(i+1)%ring.length]!;
      area += a.x*b.y-b.x*a.y;
      if (Math.hypot(a.x-b.x,a.y-b.y) < 1e-8) throw new Error('Contour has a zero-length edge');
      for (let s = r;s < shape.contours.length;s++) {
        const other = shape.contours[s]!;
        for (let j = s === r ? i+1 : 0;j < other.length;j++) {
          if (s === r && (j === i+1 || (i === 0 && j === ring.length-1))) continue;
          if (intersects(a,b,other[j]!,other[(j+1)%other.length]!)) throw new Error('Deformation folds or intersects contours; reduce the bend or revise weights');
        }
      }
    }
    if (Math.abs(area) < 1e-8) throw new Error('Contour has zero area');
    if (r > 0) {
      if (!containsPoint(shape.contours[0]!,ring[0]!)) throw new Error('Hole escaped the outer contour');
      for (let s = 1;s < r;s++) {
        const other = shape.contours[s]!;
        if (containsPoint(other,ring[0]!) || containsPoint(ring,other[0]!)) throw new Error('Nested holes are outside this prototype support');
      }
    }
  }
}
