import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { IDENTITY, transform } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION } from '../src/project/types.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { evaluateRigid } from '../src/rig/binding.ts';
import { evaluateWeighted } from '../src/rig/weighted.ts';
import type { GroupNode, PaintStyle, PathNode, SvgScene } from '../src/scene/types.ts';

const PAINT: PaintStyle = {
  fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
};
function path(id: string): PathNode {
  return {
    id, sourceId: id, name: id, kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
    commands: [
      { type: 'M', x: 0, y: -5 }, { type: 'L', x: 80, y: -5 },
      { type: 'L', x: 80, y: 5 }, { type: 'L', x: 0, y: 5 }, { type: 'Z' },
    ],
  };
}
function scene(): SvgScene {
  const root: GroupNode = {
    id: 'root', sourceId: null, name: 'Root', kind: 'group', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
    children: [path('weighted'), path('rigid'), path('edit-1')],
  };
  return {
    width: 200, height: 100, viewBox: { minX: 0, minY: 0, width: 200, height: 100 },
    preserveAspectRatio: 'none', root, title: 'Imported title', description: 'Imported description', clipPaths: [],
  };
}
function project(document: ArtworkDocument): ProjectFile {
  return {
    format: PROJECT_FORMAT, version: PROJECT_VERSION, name: 'Authored project', activeArtboardId: 'artboard-1', nextArtboard: 2,
    artboards: [{ id: 'artboard-1', name: 'Artwork',
    source: { filename: 'original.svg', originalSource: '<svg xmlns="http://www.w3.org/2000/svg"><script>untrusted()</script></svg>' },
    document: document.projectState(),
    editor: {
      mode: document.animating ? 'animate' : document.mode,
      selection: document.selection, boneSelection: document.rigSelection,
      rigVisible: true, meshVisible: true, expanded: ['root'], camera: { x: 17, y: -3, zoom: 1.5 },
      timeline: { clipId: document.clips[0]?.id ?? null, seconds: 0.75, fps: 30, speed: 0.5, loop: true },
    },
    }],
  };
}
function authored(): ArtworkDocument {
  const document = new ArtworkDocument(scene());
  document.select(['weighted']);
  document.rename('weighted', 'Corrected sleeve');
  document.transform(transform(7, 11));
  document.createBone(null, { x: 0, y: 0 }, { x: 40, y: 0 });
  document.createBone('bone-1', { x: 40, y: 0 }, { x: 80, y: 0 });
  document.select(['weighted']);
  document.bindWeighted(8);
  document.setVertexWeight('weighted', 'bone-2', [{ part: 0, contour: 0, vertex: 0 }], 1);
  document.select(['rigid']);
  document.bindRigid('bone-1');
  document.setBoneLocal('bone-1', transform(3, -2, 0.15));
  document.setMode('pose');
  document.setBoneLocal('bone-2', transform(40, 0, Math.PI / 3));
  document.setAnimating(true);
  document.createClip('Wave');
  document.insertKey('clip-1', 'bone', 'bone-2', 'rotation', 0.75, 0.8, { kind: 'cubic', x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 });
  document.insertKey('clip-1', 'artwork', 'rigid', 'opacity', 1, 0.4, 'stepped');
  document.selectBone({ id: 'bone-2', part: 'tip' });
  return document;
}

test('project roundtrip restores authored scene, corrected weighted samples, rigid offsets, clips and transient pose exactly', () => {
  const document = authored();
  const saved = document.projectState();
  const decoded = decodeProject(encodeProject(project(document)));
  const restored = ArtworkDocument.fromProject(decoded.artboards[0]!);
  assert.deepEqual(restored.projectState(), saved);
  assert.equal(restored.scene, decoded.artboards[0]!.document.scene, 'use the saved scene rather than re-importing the original source');
  assert.deepEqual(restored.selection, document.selection);
  assert.deepEqual(restored.rigSelection, { id: 'bone-2', part: 'tip' });
  assert.equal(restored.mode, 'pose');
  assert.equal(restored.animating, true);
  assert.equal(restored.canUndo, false);
  assert.equal(restored.canRedo, false);
  assert.equal(restored.undoLabel, null);
  assert.equal(restored.redoLabel, null);
  assert.equal(restored.undo(), false);
  assert.equal(restored.redo(), false);
  assert.deepEqual(evaluateRigid(restored.scene, restored.rig, restored.bindings, 'pose').world('rigid'),
    evaluateRigid(document.scene, document.rig, document.bindings, 'pose').world('rigid'));
  assert.deepEqual(evaluateWeighted(restored.weightedBindings.get('weighted')!, restored.rig, 'pose'),
    evaluateWeighted(document.weightedBindings.get('weighted')!, document.rig, 'pose'));
  assert.equal(Object.isFrozen(restored.rig), true);
  assert.equal(Object.isFrozen(restored.rig.bones), true);
  assert.equal(Object.isFrozen(restored.rig.bones[0]!.restLocal), true);
  assert.equal(Object.isFrozen(restored.rig.pose), true);
  assert.equal(Object.isFrozen(restored.rig.pose['bone-2']), true);
});

test('restoring all edit modes preserves artwork or bone selection without resetting pose', () => {
  const document = authored();
  document.select(['rigid', 'weighted']);
  const saved = project(document).artboards[0]!;
  for (const mode of ['setup', 'pose', 'animate'] as const) {
    const restored = ArtworkDocument.fromProject({ ...saved, editor: { ...saved.editor, mode } });
    assert.equal(restored.mode, mode === 'setup' ? 'setup' : 'pose');
    assert.equal(restored.animating, mode === 'animate');
    assert.deepEqual(restored.selection, ['rigid', 'weighted']);
    assert.equal(restored.rigSelection, null);
    assert.deepEqual(restored.rig.pose, saved.document.rig.pose);
  }
});

test('allocator counters and reservations survive undone node, bone and clip branches', () => {
  const document = new ArtworkDocument(scene());
  document.select(['weighted']);
  document.duplicate();
  assert.deepEqual(document.selection, ['edit-2']);
  document.undo();
  document.createBone(null, { x: 0, y: 0 }, { x: 40, y: 0 });
  document.createBone(null, { x: 0, y: 20 }, { x: 40, y: 20 });
  document.undo();
  document.setAnimating(true);
  document.createClip('Kept clip');
  document.createClip('Undone clip');
  document.undo();
  assert.equal(document.canRedo, true);
  const state = document.projectState();
  // Live IDs only: the counters, not removed-ID reservations, prevent reuse across save/reopen.
  assert.deepEqual(state.ids, { nextNode: 3, nextBone: 3, nextClip: 3, usedNodeIds: ['root', 'weighted', 'rigid', 'edit-1'] });
  const restored = ArtworkDocument.fromProject(decodeProject(encodeProject(project(document))).artboards[0]!);
  assert.equal(restored.canRedo, false);
  for (const current of [document, restored]) {
    current.setMode('setup');
    current.select(['weighted']);
    current.duplicate();
    assert.deepEqual(current.selection, ['edit-3']);
    current.createBone(null, { x: 0, y: 30 }, { x: 40, y: 30 });
    assert.equal(current.rigSelection!.id, 'bone-3');
    current.setAnimating(true);
    current.createClip('Fresh clip');
    assert.equal(current.clips.at(-1)!.id, 'clip-3');
  }
  assert.deepEqual(restored.projectState(), document.projectState());
});

test('a commit validator rejection rolls the command back without consuming redo', () => {
  const document = new ArtworkDocument(scene());
  document.select(['weighted']);
  document.rename('weighted', 'Renamed');
  document.undo();
  const before = document.projectState();
  document.setCommitValidator(state => { if (state.scene.root.children.length > 3) throw new Error('Project limit reached'); });
  document.select(['weighted']);
  assert.throws(() => document.duplicate(), /Project limit reached/);
  assert.deepEqual(document.projectState().scene, before.scene);
  assert.deepEqual(document.selection, ['weighted']);
  assert.equal(document.canUndo, false);
  assert.equal(document.redo(), true, 'The rejected command did not clear redo');
  assert.equal(document.nodes.get('weighted')!.name, 'Renamed');
});

test('opened projects start fresh history and subsequent authored commands undo and redo normally', () => {
  const original = authored();
  const restored = ArtworkDocument.fromProject(decodeProject(encodeProject(project(original))).artboards[0]!);
  restored.setAnimating(false);
  restored.setMode('setup');
  restored.select(['weighted']);
  const before = restored.projectState();
  restored.rename('weighted', 'Opened sleeve');
  const after = restored.projectState();
  assert.equal(restored.undoLabel, 'Rename layer');
  assert.equal(restored.undo(), true);
  assert.deepEqual(restored.projectState(), before);
  assert.equal(restored.canUndo, false);
  assert.equal(restored.redo(), true);
  assert.deepEqual(restored.projectState(), after);
  assert.equal(original.nodes.get('weighted')!.name, 'Corrected sleeve');
});

test('project snapshots use immutable arrays rather than exposing internal binding maps or ID sets', () => {
  const document = authored();
  const state = document.projectState();
  assert.equal(Array.isArray(state.bindings), true);
  assert.equal(Array.isArray(state.weightedBindings), true);
  for (const value of [state, state.bindings, state.weightedBindings, state.ids, state.ids.usedNodeIds]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => (state.bindings as unknown[]).pop(), TypeError);
  assert.throws(() => (state.ids.usedNodeIds as string[]).push('injected'), TypeError);
  document.setMode('setup');
  document.select(['weighted']);
  document.unbindWeighted();
  assert.equal(state.weightedBindings.length, 1);
  assert.equal(document.weightedBindings.size, 0);
});

test('project snapshots reject artwork, bone and weight previews instead of saving half a gesture', () => {
  const document = authored();
  document.setMode('setup');
  document.select(['weighted']);
  const before = document.projectState();
  document.beginGesture('Move preview');
  document.previewTransform(transform(5, 6));
  assert.throws(() => document.projectState(), /Finish or cancel.*artwork gesture/);
  document.cancelGesture();
  assert.deepEqual(document.projectState(), before);
  document.beginBoneGesture('bone-1', 'Rest preview');
  document.previewBone({ kind: 'local', local: transform(10, 20) });
  assert.throws(() => document.projectState(), /Finish or cancel.*bone gesture/);
  document.cancelGesture();
  assert.deepEqual(document.projectState(), before);
  document.beginWeightGesture('weighted', 'bone-1', 'Weight preview');
  document.previewWeightStroke([{ x: 7, y: 11 }], { operation: 'add', radius: 32, strength: 0.25 });
  assert.throws(() => document.projectState(), /Finish or cancel.*weight gesture/);
  document.cancelGesture();
  assert.deepEqual(document.projectState(), before);
});

test('material gradients on overlapping fill/stroke survive manual corrections, rebind, Animate and editable reopen', () => {
  const base = scene(), original = path('weighted');
  const leaf: PathNode = { ...original, paint: { ...PAINT, fill: 'url(#material)', stroke: 'url(#material)', strokeWidth: 6, strokeOpacity: .4 }, opacity: .65 };
  const artwork: SvgScene = { ...base, root: { ...base.root, children: [leaf] }, linearGradients: [{
    id: 'material', sourceId: 'untrusted-original-id', units: 'objectBoundingBox', transform: [1,.1,.2,1,0,0],
    x1: { value: 0, unit: 'percent' }, y1: { value: 0, unit: 'percent' },
    x2: { value: 100, unit: 'percent' }, y2: { value: 100, unit: 'percent' },
    stops: [{ offset: 0, color: '#f00', opacity: .4 }, { offset: 1, color: 'rgba(0,0,255,.7)', opacity: .8 }],
  }] };
  const document = new ArtworkDocument(artwork);
  document.createBone(null,{ x: 0,y: 0 },{ x: 40,y: 0 });
  document.createBone('bone-1',{ x: 40,y: 0 },{ x: 80,y: 0 });
  document.select(['weighted']); document.bindWeighted(4);
  const initial = document.weightedBindings.get('weighted')!;
  document.setVertexWeight('weighted','bone-2',[{ part: 0,contour: 0,vertex: 0 }],.75);
  document.setBoneLength('bone-1',44);
  document.transform(transform(6,9,.2,1.2,.9));
  const material = document.weightedBindings.get('weighted')!.parts.map(part => part.gradient);
  document.setMode('pose'); document.setBoneLocal('bone-2',transform(40,0,.4));
  document.setAnimating(true); document.createClip('Material bend');
  document.insertKey('clip-1','bone','bone-2','rotation',1,.4);
  const saved = document.projectState(), file = project(document), restoredFile = decodeProject(encodeProject(file));
  const restored = ArtworkDocument.fromProject(restoredFile.artboards[0]!);
  assert.deepEqual(restored.projectState(),saved);
  assert.deepEqual(restored.weightedBindings.get('weighted')!.parts.map(part => part.gradient),material);
  assert.deepEqual(restored.weightedBindings.get('weighted')!.manual,['0:0:0']);
  assert.deepEqual(restored.weightedBindings.get('weighted')!.parts.map(part => part.layer),['fill','stroke']);
  assert.deepEqual(restored.nodes.get('weighted')!.kind === 'path' && (restored.nodes.get('weighted') as PathNode).commands,original.commands);
  assert.equal(restoredFile.artboards[0]!.source.originalSource,file.artboards[0]!.source.originalSource);
  assert.notDeepEqual(material[0]!.transform,initial.parts[0]!.gradient!.transform);
  assert.deepEqual(evaluateWeighted(restored.weightedBindings.get('weighted')!,restored.rig,'pose'),
    evaluateWeighted(document.weightedBindings.get('weighted')!,document.rig,'pose'));
  restored.setAnimating(false); restored.setMode('setup'); restored.select(['weighted']); restored.unbindWeighted();
  assert.equal(restored.nodes.get('weighted')!.paint.fill,'url(#material)');
});
