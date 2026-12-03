import type { Point } from '../math/affine.ts';
import type { EvaluatedShape } from './contours.ts';

function xml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character]!);
}

function coordinate(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Path coordinates must be finite');
  // toFixed avoids multiplication overflow for large, but finite coordinates.
  const rounded = value.toFixed(6);
  return rounded.includes('.') ? rounded.replace(/\.?0+$/, '').replace(/^-0$/, '0') : rounded;
}

/** Fixed command topology: one M, subsequent L commands, then Z per contour. */
export function serializePath(contours: readonly (readonly Point[])[]): string {
  if (contours.length === 0) throw new Error('A shape requires at least one contour');
  return contours.map(contour => {
    if (contour.length < 3) throw new Error('A contour requires at least 3 points');
    return contour.map((point, index) =>
      `${index === 0 ? 'M' : 'L'}${coordinate(point.x)} ${coordinate(point.y)}`,
    ).join(' ') + ' Z';
  }).join(' ');
}

function dimensions(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('SVG dimensions must be finite and positive');
  }
}

function validateShapes(shapes: readonly EvaluatedShape[]): void {
  const ids = new Set<string>();
  for (const shape of shapes) {
    if (typeof shape.id !== 'string' || shape.id.length === 0 || ids.has(shape.id)) {
      throw new Error('Shape IDs must be nonempty and unique');
    }
    ids.add(shape.id);
    if (!/^#[0-9a-fA-F]{6}$/.test(shape.fill)) {
      throw new Error('Shape fill must be a solid #rrggbb color');
    }
  }
}

// Encode every code point, rather than only unsafe characters, to avoid collisions.
function attributes(shape: EvaluatedShape): string {
  const id = 'shape-' + Array.from(shape.id, character => character.codePointAt(0)!.toString(16)).join('-');
  return `id="${xml(id)}" fill="${xml(shape.fill)}" fill-rule="evenodd"`;
}

export function svgFrame(shapes: readonly EvaluatedShape[], width: number, height: number): string {
  dimensions(width, height);
  validateShapes(shapes);
  const paths = shapes.map(shape => `<path ${attributes(shape)} d="${xml(serializePath(shape.contours))}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` + paths.join('') + '</svg>';
}

/** Samples include their repeated endpoint; n samples span n - 1 equal intervals. */
export function animatedSvg(
  frames: readonly (readonly EvaluatedShape[])[],
  width: number,
  height: number,
  durationSeconds: number,
): string {
  dimensions(width, height);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Animation duration must be finite and positive');
  }
  if (frames.length < 2) throw new Error('Animation requires at least 2 frames');
  const first = frames[0]!;
  // Validate all samples before creating the document, including the last sample.
  for (const frame of frames) {
    validateShapes(frame);
    if (frame.length !== first.length) throw new Error('Animation shape topology must match');
    for (let index = 0; index < first.length; index++) {
      const shape = frame[index]!;
      const reference = first[index]!;
      if (shape.id !== reference.id || shape.fill !== reference.fill ||
          shape.contours.length !== reference.contours.length ||
          shape.contours.some((contour, contourIndex) => contour.length !== reference.contours[contourIndex]!.length)) {
        throw new Error('Animation IDs, order, fill and contour topology must match');
      }
    }
  }
  const paths = first.map((shape, index) => {
    const values = frames.map(frame => serializePath(frame[index]!.contours));
    return `<path ${attributes(shape)} d="${xml(values[0]!)}"><animate attributeName="d" dur="${durationSeconds}s" repeatCount="indefinite" calcMode="linear" values="${xml(values.join(';'))}"/></path>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` + paths.join('') + '</svg>';
}
