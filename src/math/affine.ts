/** SVG convention: [a,b,c,d,e,f] maps (x,y) to (ax+cy+e,bx+dy+f).
 * Column vectors; multiply(parent, local) applies local first. */
export type Affine = readonly [number, number, number, number, number, number];
export interface Point { readonly x: number; readonly y: number }
export const IDENTITY: Affine = Object.freeze([1, 0, 0, 1, 0, 0]);

export function multiply(a: Affine, b: Affine): Affine {
  return [
    a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1],
    a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3],
    a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5],
  ];
}

export function inverse(m: Affine): Affine {
  const det = m[0]*m[3]-m[1]*m[2];
  if (!m.every(Number.isFinite) || det === 0 || !Number.isFinite(det)) {
    throw new Error('Cannot invert a non-finite or singular affine transform');
  }
  const result: Affine = [m[3]/det, -m[1]/det, -m[2]/det, m[0]/det,
    (m[2]*m[5]-m[3]*m[4])/det, (m[1]*m[4]-m[0]*m[5])/det];
  if (!result.every(Number.isFinite)) throw new Error('Affine inverse exceeds numeric range');
  return result;
}

/** Translation * rotation * scale. Radians; positive rotation is clockwise in SVG's y-down space. */
export function transform(x: number, y: number, rotation = 0, scaleX = 1, scaleY = 1): Affine {
  const c = Math.cos(rotation), s = Math.sin(rotation);
  return [c*scaleX, s*scaleX, -s*scaleY, c*scaleY, x, y];
}

export function transformPoint(m: Affine, p: Point): Point {
  return {x:m[0]*p.x+m[2]*p.y+m[4], y:m[1]*p.x+m[3]*p.y+m[5]};
}
