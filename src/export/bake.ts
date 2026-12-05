import type { AnimationPreview } from '../animation/preview.ts';
import { decomposeTransform } from '../animation/authoring.ts';
import { smoothPath } from '../geometry/svg.ts';
import { pathData } from '../import/path.ts';
import { multiply, type Affine, type Point } from '../math/affine.ts';
import type { EvaluatedWeightedPart } from '../rig/weighted.ts';
import { evaluateRuntimeClip, type RuntimeArtboard, type RuntimeAsset, type RuntimeNode, type RuntimeWeightedBinding } from '../runtime/asset.ts';
import type { PaintStyle } from '../scene/types.ts';

export interface BakeOptions {
  /** Artboard ID; defaults to the first. */
  readonly artboard?: string;
  /** Clip ID or name. */
  readonly clip: string;
  /** Samples per second (30 or 60 recommended). */
  readonly fps?: number;
  /** true: repeat indefinitely, wrapping to the first frame; false: play once and freeze the final frame. */
  readonly loop?: boolean;
  /** Decimal places for coordinates (default 3). */
  readonly precision?: number;
  /** Prefix of every generated ID, so several baked SVGs can be inlined in one document (default "riglf"). */
  readonly idPrefix?: string;
}
export interface PosterOptions {
  readonly artboard?: string;
  /** Clip ID or name; omitted or null draws the rest pose. */
  readonly clip?: string | null;
  /** Clip seconds (play-once clamped); default 0. */
  readonly time?: number;
  readonly precision?: number;
  readonly idPrefix?: string;
}

/** Uniform 1/fps samples over [0,duration], always ending exactly on the duration. */
export function bakeSampleTimes(duration: number, fps: number): readonly number[] {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Clip duration must be positive');
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) throw new Error('Samples per second must be within 0–240');
  const intervals = Math.max(1, Math.ceil(duration * fps - 1e-9));
  if (intervals > 100_000) throw new Error('Too many samples; lower the sample rate');
  const times: number[] = [];
  for (let i = 0; i < intervals; i++) times.push(i / fps);
  times.push(duration);
  return times;
}

function xml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}
function resolveBoard(asset: RuntimeAsset, id: string | undefined): RuntimeArtboard {
  const board = id === undefined ? asset.artboards[0] : asset.artboards.find(candidate => candidate.id === id);
  if (!board) throw new Error(`Unknown artboard ${id}`);
  return board;
}
function resolveClip(board: RuntimeArtboard, clip: string) {
  const found = board.clips.find(c => c.id === clip) ?? board.clips.find(c => c.name === clip);
  if (!found) throw new Error(`Unknown clip ${clip}; available: ${board.clips.map(c => c.name).join(', ') || 'none'}`);
  return found;
}
/** Least-squares affine from rest samples to posed samples (approximate material frame). */
function fitAffine(from: readonly Point[], to: readonly Point[]): Affine {
  let sxx = 0, sxy = 0, sx = 0, syy = 0, sy = 0, n = 0;
  let ux = 0, uy = 0, u1 = 0, vx = 0, vy = 0, v1 = 0;
  for (let i = 0; i < from.length; i++) {
    const p = from[i]!, q = to[i]!;
    sxx += p.x * p.x; sxy += p.x * p.y; sx += p.x; syy += p.y * p.y; sy += p.y; n++;
    ux += q.x * p.x; uy += q.x * p.y; u1 += q.x; vx += q.y * p.x; vy += q.y * p.y; v1 += q.y;
  }
  // Solve [[sxx,sxy,sx],[sxy,syy,sy],[sx,sy,n]] · [a,c,e] = [ux,uy,u1] (and for b,d,f) by Cramer's rule.
  const det3 = (m: readonly number[]) => m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) - m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) + m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);
  const M = [sxx, sxy, sx, sxy, syy, sy, sx, sy, n], D = det3(M);
  if (!Number.isFinite(D) || Math.abs(D) < 1e-12) throw new Error('Material gradient frame cannot be fitted to a degenerate weighted mesh');
  const solve = (r0: number, r1: number, r2: number): [number, number, number] => [
    det3([r0, sxy, sx, r1, syy, sy, r2, sy, n]) / D, det3([sxx, r0, sx, sxy, r1, sy, sx, r2, n]) / D, det3([sxx, sxy, r0, sxy, syy, r1, sx, sy, r2]) / D];
  const [a, c, e] = solve(ux, uy, u1), [b, d, f] = solve(vx, vy, v1);
  return [a, b, c, d, e, f];
}

class Baker {
  private readonly defs: string[] = [];
  private readonly ids = new Map<string, string>();
  private counter = 0;
  private readonly weighted: ReadonlyMap<string, RuntimeWeightedBinding>;

  private readonly board: RuntimeArtboard;
  private readonly frames: readonly AnimationPreview[];
  private readonly keyTimes: string;
  private readonly timing: string;
  private readonly digits: number;
  private readonly prefix: string;

  constructor(board: RuntimeArtboard, frames: readonly AnimationPreview[], keyTimes: string, timing: string, digits: number, prefix: string) {
    this.board = board; this.frames = frames; this.keyTimes = keyTimes; this.timing = timing; this.digits = digits; this.prefix = prefix;
    this.weighted = new Map(board.weightedBindings.map(b => [b.nodeId, b]));
  }

  document(): string {
    const scene = this.board.scene;
    for (const clip of scene.clipPaths) {
      const shapes = clip.shapes.map(shape => `<path${this.matrixAttr('transform', shape.transform)} d="${xml(this.path(shape.commands))}" clip-rule="${shape.clipRule}"${shape.visible ? '' : ' display="none"'}/>`).join('');
      this.defs.push(`<clipPath id="${this.id(`clip:${clip.id}`)}" clipPathUnits="${clip.units}"${this.matrixAttr('transform', clip.transform)}>${shapes}</clipPath>`);
    }
    for (const gradient of scene.linearGradients) {
      const coordinate = (c: { value: number; unit: string }) => this.num(c.value) + (c.unit === 'percent' ? '%' : '');
      this.defs.push(`<linearGradient id="${this.id(`gradient:${gradient.id}`)}" gradientUnits="${gradient.units}"${this.matrixAttr('gradientTransform', gradient.transform)}`
        + ` x1="${coordinate(gradient.x1)}" y1="${coordinate(gradient.y1)}" x2="${coordinate(gradient.x2)}" y2="${coordinate(gradient.y2)}">${this.stops(gradient.stops)}</linearGradient>`);
    }
    const body = this.node(scene.root);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${this.num(scene.width)}" height="${this.num(scene.height)}" viewBox="0 0 ${this.num(scene.width)} ${this.num(scene.height)}">`
      + (this.defs.length ? `<defs>${this.defs.join('')}</defs>` : '') + body + '</svg>';
  }

  private id(key: string): string {
    let id = this.ids.get(key);
    if (!id) { id = `${this.prefix}-${this.counter++}`; this.ids.set(key, id); }
    return id;
  }
  private num(value: number): string {
    if (!Number.isFinite(value)) throw new Error('Baked values must be finite');
    const text = value.toFixed(this.digits);
    const trimmed = text.includes('.') ? text.replace(/\.?0+$/, '') : text;
    return trimmed === '-0' ? '0' : trimmed;
  }
  private path(commands: Parameters<typeof pathData>[0]): string {
    return pathData(commands).replace(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi, n => this.num(Number(n)));
  }
  private matrix(m: Affine): string { return `matrix(${m.map(v => this.num(v)).join(' ')})`; }
  private matrixAttr(name: string, m: Affine): string {
    return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0 ? '' : ` ${name}="${this.matrix(m)}"`;
  }
  private stops(stops: readonly { offset: number; color: string; opacity: number }[]): string {
    return stops.map(s => `<stop offset="${this.num(s.offset)}" stop-color="${xml(s.color)}"${s.opacity === 1 ? '' : ` stop-opacity="${this.num(s.opacity)}"`}/>`).join('');
  }
  private paintRef(value: string | null): string {
    if (value === null) return 'none';
    const match = /^url\(#([A-Za-z_][A-Za-z0-9_.:-]*)\)$/.exec(value);
    if (!match) return xml(value);
    if (!this.board.scene.linearGradients.some(g => g.id === match[1])) throw new Error(`Unresolved gradient paint ${value}`);
    return `url(#${this.id(`gradient:${match[1]}`)})`;
  }
  private paint(style: PaintStyle): string {
    const parts = [` fill="${this.paintRef(style.fill)}"`];
    if (style.fillRule !== 'nonzero') parts.push(` fill-rule="${style.fillRule}"`);
    if (style.fillOpacity !== 1) parts.push(` fill-opacity="${this.num(style.fillOpacity)}"`);
    parts.push(` stroke="${this.paintRef(style.stroke)}"`);
    if (style.stroke !== null) {
      parts.push(` stroke-width="${this.num(style.strokeWidth)}"`);
      if (style.strokeOpacity !== 1) parts.push(` stroke-opacity="${this.num(style.strokeOpacity)}"`);
      if (style.lineCap !== 'butt') parts.push(` stroke-linecap="${style.lineCap}"`);
      if (style.lineJoin !== 'miter') parts.push(` stroke-linejoin="${style.lineJoin}"`);
      if (style.miterLimit !== 4) parts.push(` stroke-miterlimit="${this.num(style.miterLimit)}"`);
      if (style.dashArray.length) parts.push(` stroke-dasharray="${style.dashArray.map(v => this.num(v)).join(' ')}"`, ` stroke-dashoffset="${this.num(style.dashOffset)}"`);
    }
    return parts.join('');
  }
  /** One value per sample; a single unchanging value is emitted statically. */
  private animate(attribute: string, values: readonly string[]): string {
    if (values.every(v => v === values[0])) return '';
    return `<animate attributeName="${attribute}" values="${xml(values.join(';'))}" keyTimes="${this.keyTimes}" calcMode="linear"${this.timing}/>`;
  }
  /** Rigid motion as translate·rotate·scale·skewX (exact at every sample; rotation unwrapped between samples). */
  private animateMatrix(attribute: string, matrices: readonly Affine[]): string {
    const strings = matrices.map(m => this.matrix(m));
    if (strings.every(s => s === strings[0])) return '';
    const parts = matrices.map(m => decomposeTransform(m));
    let previous = parts[0]!.values.rotation;
    const rotations = parts.map(({ values }) => {
      let r = values.rotation;
      while (r - previous > Math.PI) r -= 2 * Math.PI;
      while (r - previous < -Math.PI) r += 2 * Math.PI;
      previous = r;
      return r;
    });
    const deg = (r: number) => this.num(r * 180 / Math.PI);
    const component = (type: string, values: readonly string[], additive: boolean) =>
      `<animateTransform attributeName="${attribute}" type="${type}" values="${values.join(';')}" keyTimes="${this.keyTimes}" calcMode="linear"${additive ? ' additive="sum"' : ''}${this.timing}/>`;
    return component('translate', parts.map(p => `${this.num(p.values.x)} ${this.num(p.values.y)}`), false)
      + component('rotate', rotations.map(deg), true)
      + component('scale', parts.map(p => `${this.num(p.values.scaleX)} ${this.num(p.values.scaleY)}`), true)
      + component('skewX', parts.map(p => deg(Math.atan(p.residual[2]))), true);
  }

  private node(node: RuntimeNode): string {
    const samples = this.frames.map(frame => frame.artwork.get(node.id) ?? node);
    const first = samples[0]!;
    const weighted = node.kind === 'path' && this.weighted.has(node.id);
    const tag = node.kind === 'group' || weighted ? 'g' : 'path';
    let attributes = this.matrixAttr('transform', first.transform);
    if (first.opacity !== 1) attributes += ` opacity="${this.num(first.opacity)}"`;
    if (!node.visible) attributes += ' display="none"';
    if (node.clipPath !== null) attributes += ` clip-path="url(#${this.id(`clip:${node.clipPath}`)})"`;
    let children = this.animateMatrix('transform', samples.map(s => s.transform))
      + this.animate('opacity', samples.map(s => this.num(s.opacity)));
    if (node.kind === 'group') children += node.children.map(child => this.node(child)).join('');
    else if (weighted) children += this.weightedParts(node.id);
    else attributes += this.paint(node.paint) + ` d="${xml(this.path(node.commands))}"`;
    return children ? `<${tag}${attributes}>${children}</${tag}>` : `<${tag}${attributes}/>`;
  }

  /** Deforming outlines: fixed M/C…/Z topology per part across every sample, so values interpolate. */
  private weightedParts(nodeId: string): string {
    const binding = this.weighted.get(nodeId)!;
    const evaluations = this.frames.map(frame => frame.weightedLocal.get(nodeId)!.parts);
    return binding.parts.map((part, index) => {
      const rest = part.contours.map(ring => ring.map(sample => sample.point));
      const posed = evaluations.map(parts => parts[index]!);
      const values = posed.map(p => smoothPath(p.contours, rest).replace(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi, n => this.num(Number(n))));
      let fill = xml(part.fill);
      if (part.gradient) {
        const gradient = part.gradient, id = this.id(`material:${nodeId}:${index}`), points = rest.flat();
        const frames = posed.map((p: EvaluatedWeightedPart) => multiply(fitAffine(points, p.contours.flat()), gradient.transform));
        this.defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" gradientTransform="${this.matrix(frames[0]!)}" x1="${this.num(gradient.x1)}" y1="${this.num(gradient.y1)}"`
          + ` x2="${this.num(gradient.x2)}" y2="${this.num(gradient.y2)}">${this.stops(gradient.stops)}${this.animateMatrix('gradientTransform', frames)}</linearGradient>`);
        fill = `url(#${id})`;
      }
      return `<path fill="${fill}" fill-rule="evenodd"${part.opacity === 1 ? '' : ` fill-opacity="${this.num(part.opacity)}"`} stroke="none" d="${xml(values[0]!)}">${this.animate('d', values)}</path>`;
    }).join('');
  }
}

function settings(options: { readonly precision?: number; readonly idPrefix?: string }): { digits: number; prefix: string } {
  const digits = options.precision ?? 3, prefix = options.idPrefix ?? 'riglf';
  if (!Number.isInteger(digits) || digits < 0 || digits > 8) throw new Error('Precision must be an integer within 0–8');
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(prefix)) throw new Error('ID prefix must be a safe XML name (letters, digits, _, -)');
  return { digits, prefix };
}

/** Self-contained SMIL SVG of one clip, sampled at a fixed rate through the shared evaluator.
 * Static attributes hold the first frame, so renderers without SMIL show a valid pose. */
export function bakeAnimatedSvg(asset: RuntimeAsset, options: BakeOptions): string {
  const board = resolveBoard(asset, options.artboard), clip = resolveClip(board, options.clip);
  const { digits, prefix } = settings(options);
  const times = bakeSampleTimes(clip.duration, options.fps ?? 30);
  // Unwrapped evaluation: the last sample is the pose AT the duration. Looping SMIL then restarts
  // at the first value, matching the runtime's half-open [0,duration) wrap.
  const frames = times.map(t => evaluateRuntimeClip(asset, board.id, clip.id, t, false));
  const keyTimes = times.map(t => (t / clip.duration).toFixed(9).replace(/\.?0+$/, '') || '0').join(';');
  const timing = ` begin="0s" dur="${clip.duration}s" ${options.loop ?? true ? 'repeatCount="indefinite"' : 'fill="freeze"'}`;
  return new Baker(board, frames, keyTimes, timing, digits, prefix).document();
}

/** Static SVG of one evaluated frame (rest pose by default): the poster / reduced-motion fallback. */
export function bakePosterSvg(asset: RuntimeAsset, options: PosterOptions = {}): string {
  const board = resolveBoard(asset, options.artboard);
  const { digits, prefix } = settings(options);
  const clipId = options.clip === undefined || options.clip === null ? null : resolveClip(board, options.clip).id;
  const time = options.time ?? 0;
  if (!Number.isFinite(time)) throw new Error('Poster time must be finite');
  return new Baker(board, [evaluateRuntimeClip(asset, board.id, clipId, time, false)], '', '', digits, prefix).document();
}
