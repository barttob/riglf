import { transform } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';

/** Absolute parent-local TRS values. Rotation is unwrapped radians, never shortest-path. */
export interface TransformValues {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
}
export interface ArtworkValues extends TransformValues { readonly opacity: number }
/** Baselines are explicit, not the editor's transient Pose state. */
export interface AnimationDefaults {
  readonly bones: Readonly<Record<string, TransformValues>>;
  readonly artwork: Readonly<Record<string, ArtworkValues>>;
}
export type Easing = 'linear' | 'stepped' | {
  readonly kind: 'cubic';
  readonly x1: number; readonly y1: number;
  readonly x2: number; readonly y2: number;
};
export interface Keyframe {
  readonly time: number;
  readonly value: number;
  /** Outgoing segment easing; omitted means linear. */
  readonly easing?: Easing;
}
export type Track = {
  readonly target: 'bone'; readonly id: string;
  readonly property: keyof TransformValues; readonly keys: readonly Keyframe[];
} | {
  readonly target: 'artwork'; readonly id: string;
  readonly property: keyof ArtworkValues; readonly keys: readonly Keyframe[];
};
export interface AnimationClip {
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  readonly tracks: readonly Track[];
  readonly events?: readonly ClipEvent[];
}
export interface ClipEvent { readonly time: number; readonly name: string }
export const MAX_CLIP_EVENT_NAME = 160;
/** An artboard owns its own clip namespace and target baselines. */
export interface ArtboardAnimation {
  readonly artboardId: string;
  readonly defaults: AnimationDefaults;
  readonly clips: readonly AnimationClip[];
}
export interface EvaluatedClip {
  readonly time: number;
  /** Absolute local matrices, directly usable as rig pose matrices. */
  readonly bonePose: Readonly<Record<string, Affine>>;
  readonly artwork: Readonly<Record<string, { readonly transform: Affine; readonly opacity: number }>>;
}
/** Sampled absolute local values for every target, before matrices are built. */
export interface ClipValues {
  readonly time: number;
  readonly bones: Readonly<Record<string, TransformValues>>;
  readonly artwork: Readonly<Record<string, ArtworkValues>>;
}
export interface ClipEvaluator {
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  sample(seconds: number, loop?: boolean, beforeKey?: boolean): ClipValues;
  evaluate(seconds: number, loop?: boolean): EvaluatedClip;
}
const properties: readonly string[] = ['x', 'y', 'rotation', 'scaleX', 'scaleY'];
function finite(value: number): void {
  if (!Number.isFinite(value)) throw new Error('Animation values and times must be finite');
}
function validValue(property: string, value: number): void {
  finite(value);
  if (property === 'opacity' && (value < 0 || value > 1)) throw new Error('Animation opacity must be within 0–1');
}
function copyValues<T extends TransformValues>(values: T): T {
  for (const property of properties) finite(values[property as keyof TransformValues]);
  return Object.freeze({ ...values });
}
function copyEasing(easing: Easing | undefined): Easing {
  if (easing === undefined || easing === 'linear') return 'linear';
  if (easing === 'stepped') return easing;
  if (easing.kind !== 'cubic') throw new Error('Unknown animation easing');
  for (const value of [easing.x1, easing.y1, easing.x2, easing.y2]) finite(value);
  // Bounded ordinates keep opacity/scale interpolation within the key range.
  if ([easing.x1, easing.y1, easing.x2, easing.y2].some(value => value < 0 || value > 1)) {
    throw new Error('Cubic easing control coordinates must be within 0–1');
  }
  return Object.freeze({ ...easing });
}
function bezier(t: number, a: number, b: number): number {
  const s = 1 - t;
  return 3 * s * s * t * a + 3 * s * t * t * b + t * t * t;
}
function ease(progress: number, easing: Easing | undefined): number {
  if (easing === 'stepped') return 0;
  if (easing === undefined || easing === 'linear') return progress;
  // Invert x, not y: parameter t is not elapsed progress. Bisection also
  // handles zero endpoint derivatives and x1 > x2 without Newton instability.
  let low = 0, high = 1;
  for (let i = 0; i < 48; i++) {
    const middle = (low + high) / 2;
    if (bezier(middle, easing.x1, easing.x2) < progress) low = middle;
    else high = middle;
  }
  return bezier((low + high) / 2, easing.y1, easing.y2);
}
function sample(keys: readonly Keyframe[], time: number, beforeKey = false): number {
  const first = keys[0]!, last = keys[keys.length - 1]!;
  if (time <= first.time) return first.value;
  if (time > last.time || (time === last.time && !beforeKey)) return last.value;
  let low = 0, high = keys.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >>> 1;
    const keyTime = keys[middle]!.time;
    if (keyTime < time || (keyTime === time && !beforeKey)) low = middle;
    else high = middle;
  }
  const a = keys[low]!, b = keys[high]!;
  if (time === b.time) return a.easing === 'stepped' ? a.value : b.value;
  const progress = ease((time - a.time) / (b.time - a.time), a.easing);
  return (1 - progress) * a.value + progress * b.value;
}

/** The exact per-track interpolation playback uses, for editors that draw value curves. Keys must be sorted. */
export function sampleTrack(keys: readonly Keyframe[], time: number, beforeKey = false): number {
  if (!keys.length) throw new Error('A track needs at least one key');
  return sample(keys, time, beforeKey);
}

/** Validate/copy once; seeking never mutates authored keys, defaults or prior results. */
export function compileAnimation(animation: ArtboardAnimation): readonly ClipEvaluator[] {
  if (!animation.artboardId.trim()) throw new Error('Animation needs an artboard ID');
  const bones = new Map(Object.entries(animation.defaults.bones).map(([id, value]) => [id, copyValues(value)]));
  const artwork = new Map(Object.entries(animation.defaults.artwork).map(([id, value]) => {
    validValue('opacity', value.opacity);
    return [id, copyValues(value)] as const;
  }));
  const ids = new Set<string>();
  const names = new Set<string>();
  return Object.freeze(animation.clips.map(clip => {
    if (!clip.id.trim() || !clip.name.trim() || ids.has(clip.id) || names.has(clip.name)) {
      throw new Error('Clip IDs and names must be nonempty and unique per artboard');
    }
    ids.add(clip.id); names.add(clip.name);
    finite(clip.duration);
    if (clip.duration <= 0) throw new Error('Clip duration must be positive');
    const duration = clip.duration;
    let previousEvent = -1;
    for (const event of clip.events ?? []) {
      finite(event.time);
      if (event.time < 0 || event.time > duration || event.time < previousEvent) {
        throw new Error('Clip events must be in time order within the clip duration');
      }
      if (!event.name.trim() || event.name.length > MAX_CLIP_EVENT_NAME) {
        throw new Error(`Event names must contain 1–${MAX_CLIP_EVENT_NAME} characters`);
      }
      previousEvent = event.time;
    }
    const used = new Set<string>();
    const tracks = clip.tracks.map(track => {
      const targets = track.target === 'bone' ? bones : artwork;
      if (!targets.has(track.id)) throw new Error(`Unknown ${track.target} animation target: ${track.id}`);
      if (!properties.includes(track.property) && !(track.target === 'artwork' && track.property === 'opacity')) {
        throw new Error('Unsupported animation property');
      }
      const identity = JSON.stringify([track.target, track.id, track.property]);
      if (used.has(identity)) throw new Error('Duplicate animation property track');
      used.add(identity);
      if (!track.keys.length) throw new Error('Animation tracks need at least one key');
      const scale = track.property === 'scaleX' || track.property === 'scaleY';
      const keys = track.keys.map((key, index) => {
        finite(key.time); validValue(track.property, key.value);
        const previous = track.keys[index - 1];
        if (key.time < 0 || key.time > duration || (previous && key.time <= previous.time)) {
          throw new Error('Key times must increase strictly within the clip duration');
        }
        if (scale && key.value === 0) {
          throw new Error(`${track.target} ${track.id} ${track.property} at ${key.time}s must have a nonzero scale`);
        }
        if (scale && previous && previous.easing !== 'stepped' && Math.sign(previous.value) !== Math.sign(key.value)) {
          throw new Error(`${track.target} ${track.id} ${track.property} crosses zero between ${previous.time}s and ${key.time}s. Use stepped easing for a scale sign change.`);
        }
        return Object.freeze({ time: key.time, value: key.value, easing: copyEasing(key.easing) });
      });
      return { ...track, keys };
    });
    const sampleAt = (seconds: number, loop = false, beforeKey = false): ClipValues => {
      finite(seconds);
      // Play-once includes the final key; loops use [0,duration), including
      // negative pre-roll. A repeated terminal key is authored, never inserted.
      const remainder = seconds % duration;
      const time = loop ? (remainder < 0 ? remainder + duration : remainder === 0 ? 0 : remainder)
        : Math.max(0, Math.min(duration, seconds));
      const boneValues: Record<string, { -readonly [K in keyof TransformValues]: number }> = Object.create(null);
      const artValues: Record<string, { -readonly [K in keyof ArtworkValues]: number }> = Object.create(null);
      for (const [id, value] of bones) boneValues[id] = { ...value };
      for (const [id, value] of artwork) artValues[id] = { ...value };
      for (const track of tracks) {
        const value = sample(track.keys, time, beforeKey);
        if (track.target === 'bone') boneValues[track.id]![track.property] = value;
        else artValues[track.id]![track.property] = value;
      }
      return Object.freeze({ time, bones: boneValues, artwork: artValues });
    };
    return Object.freeze({ id: clip.id, name: clip.name, duration, sample: sampleAt,
      evaluate(seconds: number, loop = false): EvaluatedClip {
        const { time, bones: boneValues, artwork: artValues } = sampleAt(seconds, loop);
        const bonePose: Record<string, Affine> = Object.create(null);
        const art: Record<string, { transform: Affine; opacity: number }> = Object.create(null);
        for (const [id, v] of Object.entries(boneValues)) bonePose[id] = Object.freeze(transform(v.x, v.y, v.rotation, v.scaleX, v.scaleY));
        for (const [id, v] of Object.entries(artValues)) art[id] = Object.freeze({
          transform: Object.freeze(transform(v.x, v.y, v.rotation, v.scaleX, v.scaleY)), opacity: v.opacity,
        });
        return Object.freeze({ time, bonePose: Object.freeze(bonePose), artwork: Object.freeze(art) });
      },
    });
  }));
}

/** Blend absolute values. Rotation follows authored turns and reflections switch at the midpoint.
 * `weight` 0 = `from`, 1 = `to`; time is `to`'s. */
export function blendClipValues(from: ClipValues, to: ClipValues, weight: number): ClipValues {
  finite(weight);
  const w = Math.max(0, Math.min(1, weight));
  const lerp = (a: number, b: number): number => a * (1 - w) + b * w;
  const scale = (a: number, b: number): number => lerp(Math.abs(a), Math.abs(b)) * Math.sign(w < 0.5 ? a : b);
  const trs = (a: TransformValues, b: TransformValues): TransformValues => ({ x: lerp(a.x, b.x), y: lerp(a.y, b.y),
    rotation: lerp(a.rotation, b.rotation), scaleX: scale(a.scaleX, b.scaleX), scaleY: scale(a.scaleY, b.scaleY) });
  const source = <T>(values: Readonly<Record<string, T>>, id: string): T => {
    const value = values[id];
    if (!value) throw new Error(`Cannot blend clips with different targets: ${id}`);
    return value;
  };
  const bones: Record<string, TransformValues> = Object.create(null);
  const artwork: Record<string, ArtworkValues> = Object.create(null);
  for (const [id, b] of Object.entries(to.bones)) bones[id] = trs(source(from.bones, id), b);
  for (const [id, b] of Object.entries(to.artwork)) {
    const a = source(from.artwork, id);
    artwork[id] = { ...trs(a, b), opacity: lerp(a.opacity, b.opacity) };
  }
  return Object.freeze({ time: to.time, bones, artwork });
}
