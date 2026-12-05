import { parsePath } from '../src/import/path.ts';
import { IDENTITY, inverse, transform } from '../src/math/affine.ts';
import { PROJECT_FORMAT, PROJECT_VERSION, type ProjectFile } from '../src/project/types.ts';
import { createRigBone, EMPTY_RIG, evaluateRig, renameRigBone } from '../src/rig/authoring.ts';
import { createWeightedBinding } from '../src/rig/weighted.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { PaintStyle, PathNode, SvgScene } from '../src/scene/types.ts';

/** The weighted-arm acceptance rig as an editable project: weighted arm, rigid hand, bend clip.
 * Built in Node because the importer needs a browser DOM; geometry matches fixtures/weighted-arm.svg's layout. */
export function armProject(): ProjectFile {
  const paint: PaintStyle = { fill: '#d9825b', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1, strokeWidth: 1,
    lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0 };
  const arm: PathNode = { id: 'node-1', sourceId: 'arm', name: 'Continuous arm', kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint, clipPath: null, commands: parsePath('M60 96 L220 96 L220 124 L60 124 Z') };
  const hand: PathNode = { ...arm, id: 'node-2', sourceId: 'hand', name: 'Hand', transform: transform(220, 110),
    paint: { ...paint, fill: 'url(#gradient-0)', stroke: '#5a2e1c', strokeWidth: 2 }, commands: parsePath('M0 -18 L30 -14 Q42 0 30 14 L0 18 Z') };
  const marker: PathNode = { ...arm, id: 'node-3', sourceId: 'marker', name: 'Marker', opacity: 0.6, paint: { ...paint, fill: '#3a9d5d' },
    commands: parsePath('M20 20 H40 V40 H20 Z') };
  let rig = createRigBone(EMPTY_RIG, 'bone-1', null, { x: 60, y: 110 }, { x: 140, y: 110 });
  rig = createRigBone(rig, 'bone-2', 'bone-1', { x: 140, y: 110 }, { x: 220, y: 110 });
  rig = renameRigBone(renameRigBone(rig, 'bone-1', 'upper'), 'bone-2', 'forearm');
  const scene: SvgScene = { width: 320, height: 240, viewBox: { minX: 0, minY: 0, width: 320, height: 240 }, preserveAspectRatio: 'xMidYMid meet',
    title: '', description: '', clipPaths: [],
    linearGradients: [{ id: 'gradient-0', sourceId: 'hand-gradient', units: 'objectBoundingBox', transform: IDENTITY,
      x1: { value: 0, unit: 'percent' }, y1: { value: 0, unit: 'percent' }, x2: { value: 100, unit: 'percent' }, y2: { value: 0, unit: 'percent' },
      stops: [{ offset: 0, color: '#d9825b', opacity: 1 }, { offset: 1, color: '#f2c19b', opacity: 1 }] }],
    root: { id: 'node-0', sourceId: null, name: 'Artwork', kind: 'group', transform: IDENTITY, opacity: 1, visible: true, locked: false,
      paint, clipPath: null, children: [marker, arm, hand] } };
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, name: 'Weighted arm', activeArtboardId: 'artboard-1', nextArtboard: 2,
    artboards: [{ id: 'artboard-1', name: 'Arm', source: { filename: 'weighted-arm.svg', originalSource: '<svg/>' },
      document: { scene, rig,
        bindings: [{ nodeId: 'node-2', boneId: 'bone-2', inverseBind: inverse(evaluateRig(rig, 'setup')[1]!.world), bindWorld: hand.transform }],
        weightedBindings: [createWeightedBinding(arm, IDENTITY, rig, 8)],
        clips: [{ id: 'clip-1', name: 'Bend', duration: 2, tracks: [
          { target: 'bone', id: 'bone-2', property: 'rotation', keys: [{ time: 0, value: 0, easing: { kind: 'cubic', x1: 0.4, y1: 0, x2: 0.6, y2: 1 } },
            { time: 1, value: -Math.PI / 3, easing: { kind: 'cubic', x1: 0.4, y1: 0, x2: 0.6, y2: 1 } }, { time: 2, value: 0 }] },
          { target: 'artwork', id: 'node-3', property: 'opacity', keys: [{ time: 0, value: 0.6 }, { time: 1, value: 1 }, { time: 2, value: 0.6 }] },
        ] }, { id: 'clip-2', name: 'Raise', duration: 2, tracks: [
          { target: 'bone', id: 'bone-1', property: 'rotation', keys: [{ time: 0, value: -0.5 }, { time: 1, value: -0.6 }, { time: 2, value: -0.5 }] },
        ] }],
        ids: { nextNode: 4, nextBone: 3, nextClip: 3, usedNodeIds: ['node-0', 'node-1', 'node-2', 'node-3', 'gradient-0'] } },
      editor: { mode: 'animate', selection: [], boneSelection: null, rigVisible: true, meshVisible: false, expanded: ['node-0'],
        camera: { x: 0, y: 0, zoom: 1 }, timeline: { clipId: 'clip-1', seconds: 0, fps: 30, speed: 1, loop: true } } }] };
}
export function armAssetJson(): string { return encodeRuntimeAsset(compileRuntimeAsset(armProject())); }
