import { parsePath, type PathCommand } from './path.ts';
import { parseLength, parseNumberList } from './transforms.ts';

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Shape geometry exceeds the finite numeric range');
  return value;
}

/** Normalize supported SVG primitives without flattening curves or changing winding. */
export function normalizeShape(tag: string, attributes: Readonly<Record<string, string>>): PathCommand[] {
  const length = (name: string, fallback = 0): number => attributes[name] === undefined ? fallback : parseLength(attributes[name]);
  const nonnegative = (name: string, fallback = 0): number => {
    const value = length(name, fallback);
    if (value < 0) throw new Error(`${tag} ${name} must be nonnegative`);
    return value;
  };
  switch (tag) {
    case 'path':
      return parsePath(attributes.d ?? '');
    case 'rect': {
      const x = length('x'), y = length('y');
      const width = nonnegative('width'), height = nonnegative('height');
      let rx = nonnegative('rx'), ry = nonnegative('ry');
      if (attributes.rx === undefined) rx = ry;
      if (attributes.ry === undefined) ry = rx;
      rx = Math.min(rx, width / 2);
      ry = Math.min(ry, height / 2);
      if (width === 0 || height === 0) return [];
      const right = finite(x + width), bottom = finite(y + height);
      if (rx === 0 || ry === 0) {
        return [
          { type: 'M', x, y }, { type: 'L', x: right, y },
          { type: 'L', x: right, y: bottom }, { type: 'L', x, y: bottom }, { type: 'Z' },
        ];
      }
      const leftTangent = finite(x + rx), rightTangent = finite(right - rx);
      const topTangent = finite(y + ry), bottomTangent = finite(bottom - ry);
      return [
        { type: 'M', x: leftTangent, y },
        { type: 'L', x: rightTangent, y },
        { type: 'A', rx, ry, rotation: 0, largeArc: false, sweep: true, x: right, y: topTangent },
        { type: 'L', x: right, y: bottomTangent },
        { type: 'A', rx, ry, rotation: 0, largeArc: false, sweep: true, x: rightTangent, y: bottom },
        { type: 'L', x: leftTangent, y: bottom },
        { type: 'A', rx, ry, rotation: 0, largeArc: false, sweep: true, x, y: bottomTangent },
        { type: 'L', x, y: topTangent },
        { type: 'A', rx, ry, rotation: 0, largeArc: false, sweep: true, x: leftTangent, y },
        { type: 'Z' },
      ];
    }
    case 'circle':
    case 'ellipse': {
      const cx = length('cx'), cy = length('cy');
      let rx = tag === 'circle' ? nonnegative('r') : nonnegative('rx');
      let ry = tag === 'circle' ? rx : nonnegative('ry');
      // SVG 2 `auto` (the initial value) uses the other radius, as rect already does.
      if (tag === 'ellipse' && attributes.rx === undefined) rx = ry;
      if (tag === 'ellipse' && attributes.ry === undefined) ry = rx;
      if (rx === 0 || ry === 0) return [];
      const right = finite(cx + rx), left = finite(cx - rx);
      // Even though these extrema are not command endpoints, the ellipse must remain finite.
      finite(cy + ry);
      finite(cy - ry);
      return [
        { type: 'M', x: right, y: cy },
        { type: 'A', rx, ry, rotation: 0, largeArc: false, sweep: true, x: left, y: cy },
        { type: 'A', rx, ry, rotation: 0, largeArc: false, sweep: true, x: right, y: cy },
        { type: 'Z' },
      ];
    }
    case 'line':
      // Keep zero-length segments: round/square stroke caps can still paint them.
      return [{ type: 'M', x: length('x1'), y: length('y1') }, { type: 'L', x: length('x2'), y: length('y2') }];
    case 'polygon':
    case 'polyline': {
      const points = parseNumberList(attributes.points ?? '');
      if (points.length % 2 !== 0) throw new Error(`${tag} points require complete x,y pairs`);
      if (points.length === 0) return [];
      if (points.length / 2 + (tag === 'polygon' ? 1 : 0) > 100_000) throw new Error(`${tag} exceeds 100000 path commands`);
      const commands: PathCommand[] = [{ type: 'M', x: points[0]!, y: points[1]! }];
      for (let i = 2; i < points.length; i += 2) commands.push({ type: 'L', x: points[i]!, y: points[i + 1]! });
      if (tag === 'polygon') commands.push({ type: 'Z' });
      return commands;
    }
    default:
      throw new Error(`Unsupported SVG shape ${tag}`);
  }
}
