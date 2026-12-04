import { IDENTITY, inverse, multiply, transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { assertSimpleShape } from '../geometry/contours.ts';
import type { ContourSample } from '../geometry/contours.ts';
import { assertDisjointParts, coarseSpacingWarnings, samplePathGeometry, triangulateContours } from '../geometry/deformation.ts';
import type { PathNode } from '../scene/types.ts';
import { evaluateRig } from './authoring.ts';
import type { EvaluatedRigBone, RigMode, RigState } from './authoring.ts';
import { skinPoint } from './skinning.ts';
import type { Influence } from './skinning.ts';

export const MIN_WEIGHTED_SPACING = 1;
export const MAX_WEIGHTED_SPACING = 128;
export const MAX_WEIGHTED_BONES = 256;
export type AutomaticWeightPreset = 'tight' | 'balanced' | 'smooth';
export interface BoneWeightEnvelope {
  readonly boneId: string;
  /** Capsule radius in artboard units. */
  readonly range: number;
  /** Fraction of the radius occupied by the smooth outer falloff. */
  readonly softness: number;
}
export interface AutomaticWeightSettings {
  readonly preset: AutomaticWeightPreset;
  readonly bones: readonly BoneWeightEnvelope[];
}
const AUTOMATIC_WARNING = 'Automatic weighting: ';
export interface WeightedBinding {
  readonly nodeId: string;
  readonly spacing: number;
  readonly boneIds: readonly string[];
  readonly inverseBinds: readonly Affine[];
  readonly parts: readonly WeightedPart[];
  readonly warnings: readonly string[];
  readonly automatic?: AutomaticWeightSettings;
}
export interface WeightedPart {
  readonly fill: string;
  readonly opacity: number;
  readonly contours: readonly (readonly ContourSample[])[];
}
export type WeightedBindings = ReadonlyMap<string, WeightedBinding>;
export const EMPTY_WEIGHTED_BINDINGS: WeightedBindings = Object.freeze(new Map<string, WeightedBinding>());
export interface EvaluatedWeightedPart {
  readonly fill: string;
  readonly opacity: number;
  readonly contours: readonly (readonly Point[])[];
  /** Pose-specific earcut indices into concatenated fixed-sample contours; empty for invalid poses. */
  readonly triangles: readonly number[];
}
export interface WeightedEvaluation {
  readonly parts: readonly EvaluatedWeightedPart[];
  readonly warnings: readonly string[];
}
interface RestMesh {
  readonly contours: readonly (readonly Point[])[];
  readonly triangles: readonly number[];
}
const restMeshes = new WeakMap<WeightedPart, RestMesh>();
const evaluatedBones = new WeakMap<RigState, Partial<Record<RigMode, readonly EvaluatedRigBone[]>>>();
const NO_TRIANGLES: readonly number[] = Object.freeze([]);

/** Merge duplicate entries, discard invalid values, retain the strongest four, then normalize.
 * Scaling before accumulation avoids overflow even for duplicate Number.MAX_VALUE entries.
 * Equal strengths always prefer the smaller stable palette index. */
export function normalizeWeights(influences: readonly Influence[], boneCount: number, fallbackBone: number): readonly Influence[] {
  if (!Number.isInteger(boneCount) || boneCount < 0) throw new Error('Bone count must be a nonnegative integer');
  if (!boneCount) return Object.freeze([]);
  let maximum = 0;
  for (const { bone, weight } of influences) {
    if (Number.isInteger(bone) && bone >= 0 && bone < boneCount && Number.isFinite(weight) && weight > maximum) maximum = weight;
  }
  const merged = new Map<number, number>();
  if (maximum > 0) for (const { bone, weight } of influences) {
    if (Number.isInteger(bone) && bone >= 0 && bone < boneCount && Number.isFinite(weight) && weight > 0) {
      merged.set(bone, (merged.get(bone) ?? 0) + weight / maximum);
    }
  }
  const strongest = [...merged].filter(([, weight]) => weight > 0)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4);
  if (!strongest.length) {
    const bone = Number.isInteger(fallbackBone) && fallbackBone >= 0 && fallbackBone < boneCount ? fallbackBone : 0;
    return Object.freeze([Object.freeze({ bone, weight: 1 })]);
  }
  const sum = strongest.reduce((total, [, weight]) => total + weight, 0);
  return Object.freeze(strongest.map(([bone, weight]) => Object.freeze({ bone, weight: weight / sum })));
}

function bonesFor(rig: RigState, mode: RigMode): readonly EvaluatedRigBone[] {
  let cached = evaluatedBones.get(rig);
  if (cached?.[mode]) return cached[mode];
  const bones = [...evaluateRig(rig, mode)].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (bones.length > MAX_WEIGHTED_BONES) throw new Error(`Weighted binding supports at most ${MAX_WEIGHTED_BONES} bones`);
  cached ??= {};
  cached[mode] = bones;
  evaluatedBones.set(rig, cached);
  return bones;
}

export function automaticWeightSettings(rig: RigState, spacing: number, preset: AutomaticWeightPreset = 'balanced'): AutomaticWeightSettings {
  if (!['tight', 'balanced', 'smooth'].includes(preset)) throw new Error('Unknown automatic weighting preset');
  const scale = preset === 'tight' ? 0.5 : preset === 'smooth' ? 2 : 1;
  const softness = preset === 'tight' ? 0.2 : preset === 'smooth' ? 0.85 : 0.5;
  return Object.freeze({ preset, bones: Object.freeze(bonesFor(rig, 'setup').map(bone => Object.freeze({
    boneId: bone.id, range: Math.min(1e9, Math.max(spacing * 2, Math.hypot(bone.end.x - bone.start.x, bone.end.y - bone.start.y) * scale)), softness,
  }))) });
}

function distanceToBone(point: Point, bone: EvaluatedRigBone): number {
  const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y, length = Math.hypot(dx, dy);
  const ux = length ? dx / length : 0, uy = length ? dy / length : 0;
  const along = Math.max(0, Math.min(length, (point.x - bone.start.x) * ux + (point.y - bone.start.y) * uy));
  return Math.hypot(point.x - bone.start.x - along * ux, point.y - bone.start.y - along * uy);
}

function nearestBoneIndex(point: Point, bones: readonly EvaluatedRigBone[]): number {
  let nearest = 0, nearestDistance = Infinity;
  for (const [index, bone] of bones.entries()) {
    const distance = distanceToBone(point, bone);
    if (distance < nearestDistance) { nearest = index; nearestDistance = distance; }
  }
  return nearest;
}

/** Reweight only the existing fixed samples. A finite capsule gates softened inverse-distance
 * weights; its outer softness band uses smoothstep. No diffusion or contour resampling occurs.
 * Uncovered samples use exactly the nearest segment, with lexical ID tie-breaking. */
export function automaticWeightedBinding(binding: WeightedBinding, rig: RigState, settings: AutomaticWeightSettings): WeightedBinding {
  const bones = bonesFor(rig, 'setup');
  if (!bones.length) throw new Error('Create at least one bone before automatic weighting');
  if (!['tight', 'balanced', 'smooth'].includes(settings.preset)) throw new Error('Unknown automatic weighting preset');
  const byId = new Map<string, BoneWeightEnvelope>();
  const boneIds = Object.freeze(bones.map(bone => bone.id));
  const palette = new Map(boneIds.map((id, index) => [id, index]));
  for (const envelope of settings.bones) {
    if (!palette.has(envelope.boneId) || !bones.some(bone => bone.id === envelope.boneId) || byId.has(envelope.boneId)) {
      throw new Error('Automatic weighting envelopes must reference unique binding bones');
    }
    if (!Number.isFinite(envelope.range) || envelope.range <= 0 || envelope.range > 1e9
      || !Number.isFinite(envelope.softness) || envelope.softness < 0 || envelope.softness > 1) {
      throw new Error('Bone range must be positive and at most 1000000000; softness must be between zero and one');
    }
    byId.set(envelope.boneId, Object.freeze({ ...envelope }));
  }
  const radius = Math.max(0.5, binding.spacing / 2);
  const exponent = settings.preset === 'tight' ? 4 : settings.preset === 'smooth' ? 1 : 2;
  let uncovered = 0;
  const parts = Object.freeze(binding.parts.map(part => Object.freeze({ ...part,
    contours: Object.freeze(part.contours.map(ring => Object.freeze(ring.map(sample => {
      let nearest = 0, nearestDistance = Infinity;
      const influences: Influence[] = [];
      for (const bone of bones) {
        const index = palette.get(bone.id)!, distance = distanceToBone(sample.point, bone);
        if (distance < nearestDistance) { nearest = index; nearestDistance = distance; }
        const envelope = byId.get(bone.id);
        if (!envelope || distance > envelope.range) continue;
        const inner = envelope.range * (1 - envelope.softness);
        const t = distance <= inner ? 0 : (distance / envelope.range - (1 - envelope.softness)) / envelope.softness;
        const gate = 1 - t * t * (3 - 2 * t);
        const weight = gate * (radius / Math.hypot(distance, radius)) ** exponent;
        if (weight > 0) influences.push({ bone: index, weight });
      }
      if (!influences.length) uncovered++;
      return Object.freeze({ point: sample.point, influences: normalizeWeights(influences, boneIds.length, nearest) });
    })))),
  })));
  const warnings = binding.warnings.filter(warning => !warning.startsWith(AUTOMATIC_WARNING));
  if (uncovered) warnings.push(`${AUTOMATIC_WARNING}${uncovered} uncovered contour samples use the nearest bone. Increase bone range to cover them.`);
  const automatic = Object.freeze({ preset: settings.preset, bones: Object.freeze([...byId.values()]) });
  const samePalette = boneIds.length === binding.boneIds.length && boneIds.every((id, index) => id === binding.boneIds[index]);
  const inverseBinds = samePalette ? binding.inverseBinds : Object.freeze(bones.map(bone => Object.freeze(inverse(bone.world))));
  return Object.freeze({ ...binding, boneIds: samePalette ? binding.boneIds : boneIds, inverseBinds, parts, warnings: Object.freeze(warnings), automatic });
}

function mesh(part: WeightedPart): RestMesh {
  const cached = restMeshes.get(part);
  if (cached) return cached;
  const contours = Object.freeze(part.contours.map(ring => Object.freeze(ring.map(sample => sample.point))));
  assertSimpleShape({ id: 'weighted rest', fill: part.fill, contours });
  const result = { contours, triangles: triangulateContours(contours) };
  restMeshes.set(part, result);
  return result;
}

/** Bind artboard-space samples once. The authored path and scene hierarchy remain untouched. */
export function createWeightedBinding(node: PathNode, artworkWorld: Affine, rig: RigState, spacing: number): WeightedBinding {
  if (!Number.isFinite(spacing) || spacing < MIN_WEIGHTED_SPACING || spacing > MAX_WEIGHTED_SPACING) {
    throw new Error(`Contour spacing must be between ${MIN_WEIGHTED_SPACING} and ${MAX_WEIGHTED_SPACING}`);
  }
  inverse(artworkWorld);
  const bones = bonesFor(rig, 'setup');
  if (!bones.length) throw new Error('Create at least one bone before weighted binding');
  // Maximum singular value converts an artboard spacing/error bound to local coordinates,
  // including rotated nonuniform scales and shears (not just the matrix's diagonal).
  const scale = Math.max(Math.abs(artworkWorld[0]), Math.abs(artworkWorld[1]), Math.abs(artworkWorld[2]), Math.abs(artworkWorld[3]));
  const a = artworkWorld[0] / scale, b = artworkWorld[1] / scale, c = artworkWorld[2] / scale, d = artworkWorld[3] / scale;
  const trace = a * a + b * b + c * c + d * d, determinant = a * d - b * c;
  const maximumScale = scale * Math.sqrt((trace + Math.sqrt(Math.max(0, trace * trace - 4 * determinant * determinant))) / 2);
  if (!Number.isFinite(maximumScale) || maximumScale <= 0) throw new Error('Artwork transform exceeds the sampling numeric range');
  const geometry = samplePathGeometry(node, spacing / maximumScale);
  const parts = Object.freeze(geometry.parts.map(part => Object.freeze({
    fill: part.fill, opacity: part.opacity,
    contours: Object.freeze(part.contours.map(ring => Object.freeze(ring.map(localPoint => {
      const point = Object.freeze(transformPoint(artworkWorld, localPoint));
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Artwork samples exceed the finite numeric range');
      return Object.freeze({ point, influences: Object.freeze([]) });
    })))),
  })));
  for (const part of parts) mesh(part);
  return automaticWeightedBinding(Object.freeze({
    nodeId: node.id, spacing, boneIds: Object.freeze(bones.map(bone => bone.id)),
    inverseBinds: Object.freeze(bones.map(bone => Object.freeze(inverse(bone.world)))),
    parts, warnings: Object.freeze([...coarseSpacingWarnings(parts.map(part => part.contours[0]!.map(sample => sample.point)), spacing)]),
  }), rig, automaticWeightSettings(rig, spacing));
}

/** Returns artboard contours, independent of any current rigid ancestor. Never resample a pose.
 * Invalid folds keep their contours for visible SVG rendering, but publish no misleading mesh. */
export function evaluateWeighted(binding: WeightedBinding, rig: RigState, mode: RigMode): WeightedEvaluation {
  const worlds = new Map(bonesFor(rig, mode).map(bone => [bone.id, bone.world]));
  const palette = binding.boneIds.map((id, index) => {
    const world = worlds.get(id), inverseBind = binding.inverseBinds[index];
    if (!world || !inverseBind) throw new Error(`Weighted binding references missing bone ${id}; rebind after rest edits`);
    return multiply(world, inverseBind);
  });
  const warnings = [...binding.warnings];
  const parts = binding.parts.map((part, partIndex): EvaluatedWeightedPart => {
    const rest = mesh(part);
    if (mode === 'setup') return { fill: part.fill, opacity: part.opacity, contours: rest.contours, triangles: rest.triangles };
    let pinching = false, folding = false;
    const contours = part.contours.map(ring => ring.map(sample => {
      // The linear part of this sample's blended palette is the local LBS map.
      // It detects rotational cancellation without blaming an arbitrary rest
      // triangulation for a perfectly valid newly concave posed boundary.
      let a = 0, b = 0, c = 0, d = 0;
      for (const influence of sample.influences) {
        const matrix = palette[influence.bone]!;
        a += influence.weight * matrix[0]; b += influence.weight * matrix[1];
        c += influence.weight * matrix[2]; d += influence.weight * matrix[3];
      }
      const determinant = a * d - b * c;
      if (determinant <= 0) folding = true;
      if (!Number.isFinite(determinant) || Math.abs(determinant) < 0.05) pinching = true;
      const point = skinPoint(sample.point, sample.influences, palette);
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Weighted pose exceeds the finite numeric range');
      return point;
    }));
    let triangles = NO_TRIANGLES;
    try {
      assertSimpleShape({ id: binding.nodeId, fill: part.fill, contours });
      if (!folding && !pinching) triangles = triangulateContours(contours);
    } catch (error) {
      warnings.push(`Part ${partIndex + 1}: ${error instanceof Error ? error.message : 'Invalid deformed contour'}`);
    }
    if (folding || pinching) {
      warnings.push(`Part ${partIndex + 1}: LBS ${folding ? 'folds or local orientation inversion' : 'pinching or degenerate local transforms'}; reduce the bend or rebind with finer spacing`);
    }
    return { fill: part.fill, opacity: part.opacity, contours, triangles };
  });
  if (mode === 'pose' && parts.length > 1) {
    try {
      assertDisjointParts(parts);
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : 'Deformed filled parts overlap');
      return { parts: parts.map(part => ({ ...part, triangles: NO_TRIANGLES })), warnings };
    }
  }
  return { parts, warnings };
}

/** Refresh rest inverses without moving Setup samples. Stable IDs remap surviving influences;
 * deletion renormalizes them, and samples losing every influence use nearest surviving segments. */
export function rebindWeightedRest(oldRig: RigState, newRig: RigState, bindings: WeightedBindings): WeightedBindings {
  if (!bindings.size || oldRig.bones === newRig.bones) return bindings;
  const bones = bonesFor(newRig, 'setup');
  if (!bones.length) return EMPTY_WEIGHTED_BINDINGS;
  const oldBones = bonesFor(oldRig, 'setup');
  if (bones.length === oldBones.length && bones.every((bone, index) => bone.id === oldBones[index]!.id
    && bone.world.every((value, component) => value === oldBones[index]!.world[component]))) return bindings;
  const indices = new Map(bones.map((bone, index) => [bone.id, index]));
  const boneIds = Object.freeze(bones.map(bone => bone.id));
  const inverseBinds = Object.freeze(bones.map(bone => Object.freeze(inverse(bone.world))));
  const result = new Map<string, WeightedBinding>();
  for (const [id, binding] of bindings) {
    const remap = binding.boneIds.map(boneId => indices.get(boneId));
    let uncovered = 0;
    const parts = Object.freeze(binding.parts.map(part => Object.freeze({ ...part,
      contours: Object.freeze(part.contours.map(ring => Object.freeze(ring.map(sample => {
        const surviving = sample.influences.flatMap(influence => {
          const bone = remap[influence.bone];
          return bone === undefined ? [] : [{ bone, weight: influence.weight }];
        });
        if (!surviving.length) uncovered++;
        return Object.freeze({ point: sample.point, influences: surviving.length
          ? normalizeWeights(surviving, bones.length, 0) : normalizeWeights([], bones.length, nearestBoneIndex(sample.point, bones)) });
      })))),
    })));
    const automatic = binding.automatic ? Object.freeze({ ...binding.automatic,
      bones: Object.freeze(binding.automatic.bones.filter(envelope => indices.has(envelope.boneId))),
    }) : undefined;
    const warnings = uncovered ? Object.freeze([...binding.warnings,
      `${AUTOMATIC_WARNING}${uncovered} samples lost their influences after a rig edit and use the nearest bone.`]) : binding.warnings;
    result.set(id, Object.freeze({ ...binding, boneIds, inverseBinds, parts, warnings, ...(automatic ? { automatic } : {}) }));
  }
  return result;
}

/** Artwork editing applies this same artboard delta to authored placement and Setup samples.
 * Bind inverses deliberately remain rig-relative: the new placement is what gets skinned. */
export function transformWeighted(binding: WeightedBinding, delta: Affine): WeightedBinding {
  inverse(delta);
  if (delta.every((value, index) => value === IDENTITY[index])) return binding;
  const parts = Object.freeze(binding.parts.map(part => Object.freeze({ ...part,
    contours: Object.freeze(part.contours.map(ring => Object.freeze(ring.map(sample => {
      const point = Object.freeze(transformPoint(delta, sample.point));
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Transformed samples exceed the finite numeric range');
      return Object.freeze({ point, influences: sample.influences });
    })))),
  })));
  for (const part of parts) mesh(part);
  return Object.freeze({ ...binding, parts });
}
