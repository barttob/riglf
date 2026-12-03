import { IDENTITY, multiply, transform } from '../math/affine.ts';
import { createSkeleton, forwardKinematics } from '../rig/skeleton.ts';
import type { Skeleton } from '../rig/skeleton.ts';
import { bindContours, capsuleOutline, evaluateContours, samplePolygon } from '../geometry/contours.ts';
import type { BoundShape, EvaluatedShape } from '../geometry/contours.ts';

export const PROOF_WIDTH = 520;
export const PROOF_HEIGHT = 280;
export const PROOF_SAMPLE_RATE = 60;
export type Quality = 'draft' | 'fine';
export interface ProofScene { readonly skeleton: Skeleton; readonly shapes: readonly BoundShape[] }
export const QUALITY = {
  draft:{spacing:8,arcSegments:8}, fine:{spacing:2,arcSegments:32},
} as const;

/** Explicit normalization of the two known fixtures, not an SVG parser or automatic binder. */
export function createProofScene(quality: Quality): ProofScene {
  const settings = QUALITY[quality];
  const skeleton = createSkeleton([
    {id:'upper',name:'Upper arm',parent:null,length:80,restLocal:IDENTITY},
    {id:'forearm',name:'Forearm',parent:0,length:70,restLocal:transform(80,0)},
  ]);
  // The chosen transition is authored fixture data, not a general automatic-weighting heuristic.
  const weights = (p: {x:number}) => {
    const t = Math.max(0,Math.min(1,(p.x-50)/60));
    const w = t*t*(3-2*t);
    return [{bone:0,weight:1-w},{bone:1,weight:w}];
  };
  const square = (low: number,high: number) => samplePolygon([
    {x:low,y:low},{x:high,y:low},{x:high,y:high},{x:low,y:high},
  ],settings.spacing);
  const nested = multiply(transform(30,20),transform(0,0,Math.PI/12,1.5,0.75));
  return {skeleton,shapes:[
    bindContours('nested-hole','#467fcf',[square(0,100),square(30,70)],nested,transform(0,120),weights),
    bindContours('stroked-arm','#467fcf',[capsuleOutline(150,14,settings.arcSegments,settings.spacing)],
      IDENTITY,transform(290,180),weights),
  ]};
}

export function evaluateProof(scene: ProofScene, bendDegrees: number): readonly EvaluatedShape[] {
  if (!Number.isFinite(bendDegrees) || bendDegrees < 0 || bendDegrees > 100) throw new Error('Proof bend must be between 0 and 100 degrees');
  return evaluateContours(scene.shapes,scene.skeleton,
    forwardKinematics(scene.skeleton,[IDENTITY,transform(80,0,-bendDegrees*Math.PI/180)]));
}

/** A two-second straight/bent/straight proof, not an authored timeline or exporter API. */
export function proofAngle(timeSeconds: number): number {
  return 45*(1-Math.cos(Math.PI*timeSeconds));
}
export function proofFrames(scene: ProofScene): readonly (readonly EvaluatedShape[])[] {
  return Array.from({length:2*PROOF_SAMPLE_RATE+1},(_,i) => evaluateProof(scene,proofAngle(i/PROOF_SAMPLE_RATE)));
}
