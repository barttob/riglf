import assert from 'node:assert/strict';
import { test } from 'node:test';
import { animationDefaults } from '../src/animation/authoring.ts';
import { compileAnimation } from '../src/animation/clips.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, inverse, transform } from '../src/math/affine.ts';
import { createRigBone, EMPTY_RIG, evaluateRig, setRigLocal } from '../src/rig/authoring.ts';
import { evaluateRigid } from '../src/rig/binding.ts';
import { createWeightedBinding, evaluateWeighted } from '../src/rig/weighted.ts';
import type { PathNode, SvgScene } from '../src/scene/types.ts';
import { decodeProject, encodeProject, MAX_PROJECT_BYTES, MAX_PROJECT_CHARACTERS, PROJECT_LIMITS } from '../src/project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION } from '../src/project/types.ts';
import type { ProjectFile } from '../src/project/types.ts';

function fixture(): ProjectFile {
  const paint = { fill: '#f80', stroke: 'rgba(20, 40, 60, 0.5)', fillRule: 'evenodd' as const,
    fillOpacity: 0.7, strokeOpacity: 0.6, strokeWidth: 0, lineCap: 'round' as const,
    lineJoin: 'bevel' as const, miterLimit: 4, dashArray: [2, 4], dashOffset: -1 };
  const mesh: PathNode = { id: 'node-2', sourceId: 'original-shape', name: 'Authored mesh', kind: 'path', sourceKind: 'path',
    transform: IDENTITY, opacity: 0.8, visible: true, locked: false, paint, clipPath: null, commands: parsePath('M0 0 L40 0 L40 20 L0 20 Z') };
  const rigid: PathNode = { ...mesh, id: 'edit-7', name: 'Rigid shape', transform: transform(60, 0), clipPath: 'clip-0' };
  let rig = createRigBone(EMPTY_RIG, 'bone-1', null, { x: 0, y: 0 }, { x: 40, y: 0 });
  rig = createRigBone(rig, 'bone-2', 'bone-1', { x: 40, y: 0 }, { x: 80, y: 0 });
  rig = setRigLocal(rig, 'bone-2', transform(40, 0, 0.2), 'pose');
  const weighted = createWeightedBinding(mesh, IDENTITY, rig, 8);
  // Deliberate user corrections: neither decode nor encode may rebind, normalize or resample.
  const corrected = { ...weighted, warnings: ['Authored warning <not markup>'], parts: weighted.parts.map(part => ({ ...part,
    contours: part.contours.map(ring => ring.map((sample, index) => ({
      point: { x: sample.point.x + 0.125, y: sample.point.y - 0.25 },
      influences: index % 2 ? [{ bone: 1, weight: 0.7 }, { bone: 0, weight: 0.3 }] : [{ bone: 0, weight: 1 }],
    }))),
  })) };
  const scene: SvgScene = { width: 120, height: 80, viewBox: { minX: -10, minY: -10, width: 120, height: 80 }, preserveAspectRatio: 'xMidYMid meet',
    title: 'Title <script>opaque</script>', description: 'Metadata url(https://example.invalid/a) remains text',
    root: { id: 'node-0', sourceId: null, name: 'Artwork', kind: 'group', transform: IDENTITY, opacity: 1, visible: true, locked: false,
      paint, clipPath: null, children: [mesh, rigid] },
    clipPaths: [{ id: 'clip-0', sourceId: 'source-clip', units: 'userSpaceOnUse', display: true, transform: IDENTITY,
      shapes: [{ transform: IDENTITY, commands: parsePath('M0 0 H100 V70 H0 Z'), clipRule: 'nonzero', visible: true }] }] };
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, name: 'Corrected character',
    source: { filename: 'character.svg', originalSource: '<svg onload="evil()"><script>evil()</script><image href="https://example.invalid/"/></svg>' },
    document: { scene, rig, bindings: [{ nodeId: rigid.id, boneId: 'bone-1', inverseBind: inverse(evaluateRig(rig, 'setup')[0]!.world), bindWorld: rigid.transform }],
      weightedBindings: [corrected], clips: [{ id: 'clip-1', name: 'Bend', duration: 2, tracks: [
        { target: 'bone', id: 'bone-2', property: 'rotation', keys: [{ time: 0, value: 0 }, { time: 2, value: 0.4, easing: { kind: 'cubic', x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 } }] },
        { target: 'artwork', id: 'edit-7', property: 'opacity', keys: [{ time: 0, value: 0.8, easing: 'stepped' }, { time: 2, value: 0.4 }] },
      ] }], ids: { nextNode: 10, nextBone: 3, nextClip: 2, usedNodeIds: ['node-0','node-2','edit-7','clip-0','edit-9'] } },
    editor: { mode: 'animate', selection: ['node-2'], boneSelection: null, rigVisible: true, meshVisible: true, expanded: ['node-0'], camera: { x: 12, y: -4, zoom: 1.5 },
      timeline: { clipId: 'clip-1', seconds: 1.25, fps: 24, speed: 0.75, loop: true } } };
}
// Deliberately mutable/partially invalid fixture surface for rejection tests.
// Leaf values are unknown: these tests exercise runtime validation, not TS types.
type FixtureArray<T> = [T, T, ...T[]];
interface FixtureKey { time: unknown; value: unknown; easing: Record<string, unknown> }
interface FixtureTrack { target: unknown; id: unknown; property: unknown; keys: FixtureArray<FixtureKey> }
interface FixturePath {
  id: unknown; transform: unknown; clipPath: unknown;
  commands: FixtureArray<Record<string, unknown>>; [key: string]: unknown;
}
interface FixturePart {
  fill: unknown; opacity: unknown;
  contours: FixtureArray<FixtureArray<{ point: { x: unknown; y: unknown }; influences: { bone: unknown; weight: unknown }[] }>>;
}
interface JsonFixture {
  format?: unknown; version: unknown;
  source: { originalSource: string; filename: unknown; [key: string]: unknown };
  document: {
    scene: {
      width: unknown; description: unknown; preserveAspectRatio: unknown; viewBox: { width: unknown };
      root: { id: unknown; transform: unknown; opacity: unknown; paint: Record<string, unknown>; children: FixtureArray<FixturePath>; [key: string]: unknown };
      clipPaths: FixtureArray<{ id: unknown; units: unknown; shapes: FixtureArray<{ transform: unknown }>; [key: string]: unknown }>;
    };
    rig: { bones: FixtureArray<{ id: unknown; parentId: unknown }>; pose: Record<string, unknown> };
    bindings: FixtureArray<{ nodeId: unknown; boneId: unknown; inverseBind: unknown }>;
    weightedBindings: FixtureArray<{ boneIds: unknown[]; inverseBinds: unknown[]; parts: FixtureArray<FixturePart> }>;
    clips: FixtureArray<{ tracks: FixtureArray<FixtureTrack> }>;
    ids: { nextBone: unknown; nextClip: unknown; nextNode: unknown; usedNodeIds: string[] };
  };
  editor: {
    selection: unknown[]; boneSelection: unknown; expanded: unknown[]; camera: { zoom: unknown };
    timeline: { seconds: unknown; clipId: unknown; fps: unknown; speed: unknown };
  };
}
function editable() { return JSON.parse(encodeProject(fixture())); }
function reject(change: (project: JsonFixture) => void, expected: RegExp): void {
  const project = editable(); change(project);
  assert.throws(() => decodeProject(JSON.stringify(project)), expected);
  assert.throws(() => encodeProject(project), expected);
}
function assertFrozen(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    assert.ok(Object.isFrozen(value));
    for (const child of Object.values(value)) assertFrozen(child);
  }
}

test('project roundtrip preserves authored scene, metadata, corrected mesh, bindings, keys and evaluated poses exactly', () => {
  const authored = fixture(), before = JSON.stringify(authored), encoded = encodeProject(authored), restored = decodeProject(encoded);
  assert.equal(JSON.stringify(authored), before, 'writer does not mutate or freeze input');
  assert.equal(Object.isFrozen(authored.document.scene), false);
  assert.deepEqual(restored, authored);
  assert.notEqual(restored.document.scene, authored.document.scene);
  assertFrozen(restored);
  assert.equal(encodeProject(restored), encoded);
  for (const mode of ['setup','pose'] as const) {
    assert.deepEqual(evaluateRig(restored.document.rig, mode), evaluateRig(authored.document.rig, mode));
    assert.deepEqual(evaluateWeighted(restored.document.weightedBindings[0]!, restored.document.rig, mode), evaluateWeighted(authored.document.weightedBindings[0]!, authored.document.rig, mode));
    const evaluate = (project: ProjectFile) => evaluateRigid(project.document.scene, project.document.rig, new Map(project.document.bindings.map(b => [b.nodeId, b])), mode).world('edit-7');
    assert.deepEqual(evaluate(restored), evaluate(authored));
  }
  const evaluate = (project: ProjectFile) => compileAnimation({ artboardId: project.document.scene.root.id,
    defaults: animationDefaults(project.document.scene, project.document.rig), clips: project.document.clips })[0]!.evaluate(1.25);
  assert.deepEqual(evaluate(restored), evaluate(authored));
  assert.ok(encoded.includes('originalSource'));
  assert.equal(Array.isArray(JSON.parse(encoded).document.bindings), true);
});

test('version dispatch rejects missing/wrong format and unsupported versions without claiming migration', () => {
  for (const version of [undefined, 0, 2, -1, '1', null, 1.5]) reject(p => { p.version = version; }, /\$\.version:/);
  reject(p => { delete p.format; }, /\$\.format/);
  reject(p => { p.format = 'svg'; }, /\$\.format/);
  assert.throws(() => decodeProject('{'), /JSON/);
});

test('unsafe normalized paints are rejected while source and metadata remain opaque text', () => {
  for (const fill of ['url(#x)','url(https://example.invalid/a)','var(--x)','context-fill','context-stroke','currentColor','inherit','CanvasText','r\\65 d','#12345','rgb(1 2 3);color:red','rgb(calc(1) 2 3)','rgb(1, 2)','hsl(1 2 3)']) {
    reject(p => { p.document.scene.root.paint.fill = fill; }, /paint\.fill/);
    reject(p => { p.document.weightedBindings[0].parts[0].fill = fill; }, /parts\[0\]\.fill/);
  }
  for (const fill of ['#f80','#f80a','#ff8800','#ff880080','RebeccaPurple','transparent','rgb(12, 34, 56)','rgba(12, 34, 56, 0.5)','rgb(10% 20% 30% / 50%)','hsl(120deg 50% 40% / .2)']) {
    const p = editable(); p.document.scene.root.paint.fill = fill;
    assert.equal(decodeProject(encodeProject(p)).document.scene.root.paint.fill, fill);
  }
  const p = editable();
  p.source.originalSource = '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///secret">]><svg onload="evil()">&x;</svg>';
  p.source.filename = '<img src=x onerror=evil()>';
  p.document.scene.description = '<script>evil()</script> url(https://example.invalid/)';
  assert.deepEqual(decodeProject(encodeProject(p)).source, p.source);
});

test('prototype keys, unsafe IDs, extra fields and non-JSON writer inputs are rejected', () => {
  const encoded = encodeProject(fixture());
  for (const key of ['__proto__','constructor','prototype']) {
    assert.throws(() => decodeProject(encoded.replace('"name":"Corrected character"', `"${key}":{},"name":"Corrected character"`)), /Prototype-pollution/);
    reject(p => { p.document.scene.root.id = key; }, /safe nonempty local ID/);
  }
  reject(p => { p.document.scene.root.commands = []; }, /Unknown field/);
  reject(p => { p.document.scene.clipPaths[0].href = 'https://example.invalid'; }, /Unknown field/);
  const cyclic = editable(); cyclic.source.extra = cyclic;
  assert.throws(() => encodeProject(cyclic), /Cyclic/);
  const accessor = editable(); Object.defineProperty(accessor, 'name', { get() { throw new Error('getter executed'); }, enumerable: true });
  assert.throws(() => encodeProject(accessor), /not an accessor/);
  const nonfinite = editable(); nonfinite.document.scene.width = Infinity;
  assert.throws(() => encodeProject(nonfinite), /finite number/);
});

test('scene/rig references, cycles, duplicate IDs and missing or extra poses fail at actionable paths', () => {
  reject(p => { p.document.rig.bones[0].parentId = 'bone-2'; }, /bones\[0\]\.parentId:.*cycle/);
  reject(p => { p.document.rig.bones[0].parentId = 'absent'; }, /parentId:.*Unknown/);
  reject(p => { p.document.rig.bones[1].id = 'bone-1'; }, /bones\[1\]\.id:.*Duplicate/);
  reject(p => { delete p.document.rig.pose['bone-2']; }, /pose\.bone-2:.*Missing/);
  reject(p => { p.document.rig.pose.ghost = IDENTITY; }, /pose\.ghost:.*Unknown/);
  reject(p => { p.document.scene.root.children[1].id = 'node-2'; }, /Duplicate ID/);
  reject(p => { p.document.scene.clipPaths[0].id = 'node-2'; }, /Duplicate ID/);
  reject(p => { p.document.scene.root.children[0].clipPath = 'missing'; }, /clipPath:.*Unknown/);
  reject(p => { p.document.scene.root.children[0].clipPath = 'url(#clip-0)'; }, /clipPath:.*safe/);
  reject(p => { p.document.bindings[0].boneId = 'missing'; }, /boneId:.*Unknown/);
  reject(p => { p.document.bindings[0].nodeId = 'node-0'; }, /root cannot be bound/);
  reject(p => { p.document.bindings[0].nodeId = 'node-2'; }, /only one rigid or weighted/);
  reject(p => { p.document.bindings[0].inverseBind = [1, 0, 0, 0, 0, 0]; }, /inverseBind:.*singular/);
  reject(p => { p.document.scene.root.transform = [1, 0, 0, 1, 0]; }, /exactly six/);
});

test('normalized geometry, paint properties, clip shapes and viewport are fully checked', () => {
  reject(p => { p.document.scene.root.children[0].commands[0].type = 'H'; }, /commands\[0\]\.type/);
  reject(p => { p.document.scene.root.children[0].commands[0].href = 'x'; }, /commands\[0\]\.href:.*Unknown/);
  reject(p => { p.document.scene.root.children[0].commands[0].type = 'L'; }, /must start with M/);
  reject(p => { p.document.scene.root.children[0].commands = [{ type: 'M', x: 0, y: 0 }, { type: 'A', x: 10, y: 0, rx: -1, ry: 1, rotation: 0, largeArc: false, sweep: true }]; }, /commands\[1\]\.rx/);
  reject(p => { p.document.scene.root.children[0].commands = [{ type: 'M', x: 0, y: 0 }, { type: 'A', x: 10, y: 0, rx: 1, ry: 1, rotation: 0, largeArc: 1, sweep: true }]; }, /largeArc:.*boolean/);
  reject(p => { p.document.scene.root.opacity = 1.1; }, /root\.opacity/);
  reject(p => { p.document.scene.root.paint.dashArray = [-1]; }, /dashArray\[0\]/);
  reject(p => { p.document.scene.root.paint.fillRule = 'inherit'; }, /fillRule/);
  reject(p => { p.document.scene.viewBox.width = 0; }, /viewBox\.width:.*positive/);
  reject(p => { p.document.scene.width = '100%'; }, /scene\.width:.*finite/);
  reject(p => { p.document.scene.preserveAspectRatio = 'none; color:red'; }, /preserveAspectRatio/);
  reject(p => { p.document.scene.clipPaths[0].units = 'external'; }, /units/);
  reject(p => { p.document.scene.clipPaths[0].shapes[0].transform = [0,0,0,0,0,0]; }, /shapes\[0\]\.transform:.*singular/);
});

test('weighted samples retain corrected values but reject malformed palettes, influences and topology', () => {
  reject(p => { p.document.scene.root.children[0].clipPath = 'clip-0'; }, /clipped artwork/);
  reject(p => { p.document.scene.root.clipPath = 'clip-0'; }, /clipped ancestors/);
  reject(p => { p.document.weightedBindings[0].boneIds[1] = 'bone-1'; }, /boneIds\[1\]:.*Duplicate/);
  reject(p => { p.document.weightedBindings[0].boneIds[1] = 'absent'; }, /boneIds\[1\]:.*Unknown/);
  reject(p => { p.document.weightedBindings[0].inverseBinds.pop(); }, /exactly one inverse bind/);
  for (const influences of [[], [{ bone: 0, weight: 0.5 }], [{ bone: 0, weight: 1.1 }], [{ bone: 2, weight: 1 }], [{ bone: 0, weight: 0.5 }, { bone: 0, weight: 0.5 }], [{ bone: -1, weight: 1 }]]) {
    reject(p => { p.document.weightedBindings[0].parts[0].contours[0][0].influences = influences; }, /influences/);
  }
  reject(p => { p.document.weightedBindings[0].parts[0].contours[0][1].point = p.document.weightedBindings[0].parts[0].contours[0][0].point; }, /zero-length edge/);
  reject(p => { p.document.weightedBindings[0].parts[0].contours[0] = [
    { point: { x: 0, y: 0 }, influences: [{ bone: 0, weight: 1 }] },
    { point: { x: 10, y: 10 }, influences: [{ bone: 0, weight: 1 }] },
    { point: { x: 0, y: 10 }, influences: [{ bone: 0, weight: 1 }] },
    { point: { x: 10, y: 0 }, influences: [{ bone: 0, weight: 1 }] },
  ]; }, /folds or intersects/);
  reject(p => { p.document.weightedBindings[0].parts.push(p.document.weightedBindings[0].parts[0]); }, /overlaps/);
});

test('animation targets, keys, easing, duplicate tracks and editor context are validated', () => {
  reject(p => { p.document.clips[0].tracks[0].id = 'absent'; }, /tracks\[0\]\.id:.*Unknown/);
  reject(p => { p.document.clips[0].tracks[0].keys[1].time = 0; }, /time:.*strictly/);
  reject(p => { p.document.clips[0].tracks[0].keys[1].easing.x1 = 2; }, /easing\.x1/);
  reject(p => { p.document.clips[0].tracks[0].property = 'opacity'; }, /property/);
  reject(p => { p.document.clips[0].tracks[1].keys[0].value = -0.1; }, /keys\[0\]\.value/);
  reject(p => { p.document.clips[0].tracks.push(p.document.clips[0].tracks[0]); }, /Duplicate/);
  reject(p => { p.document.clips.push(p.document.clips[0]); }, /Duplicate ID/);
  reject(p => { p.editor.selection = ['missing']; }, /selection\[0\]/);
  reject(p => { p.editor.boneSelection = { id: 'bone-1', part: 'tip' }; }, /exclusive/);
  reject(p => { p.editor.expanded = ['node-2']; }, /existing groups/);
  reject(p => { p.editor.camera.zoom = 0; }, /camera\.zoom/);
  reject(p => { p.editor.timeline.seconds = 2.1; }, /timeline\.seconds/);
  reject(p => { p.editor.timeline.clipId = 'absent'; }, /timeline\.clipId/);
  reject(p => { p.editor.timeline.fps = 0; }, /timeline\.fps/);
  reject(p => { p.editor.timeline.speed = -1; }, /timeline\.speed/);
});

test('opacity-only and static clips do not require transform tracks or generated geometry', () => {
  const p = editable();
  p.document.clips[0].tracks = [p.document.clips[0].tracks[1]];
  assert.deepEqual(decodeProject(encodeProject(p)), p);
  p.document.clips[0].tracks = [];
  assert.deepEqual(decodeProject(encodeProject(p)), p);
  p.document.clips = []; p.editor.timeline.clipId = null; p.editor.timeline.seconds = 0;
  assert.deepEqual(decodeProject(encodeProject(p)), p);
});

test('allocator counters cannot reuse live or removed reserved generated IDs', () => {
  reject(p => { p.document.ids.nextBone = 2; }, /nextBone:.*bone-2/);
  reject(p => { p.document.ids.nextClip = 1; }, /nextClip:.*clip-1/);
  reject(p => { p.document.ids.nextNode = 9; }, /nextNode:.*edit-9/);
  reject(p => { p.document.ids.usedNodeIds = ['node-0','node-2','edit-7','edit-9']; }, /Missing reservation.*clip-0/);
  reject(p => { p.document.ids.nextNode = Number.MAX_SAFE_INTEGER + 1; }, /nextNode/);
});

test('source character, UTF-8 byte, depth, sample and metadata budgets fail before unbounded work', () => {
  assert.throws(() => decodeProject(' '.repeat(MAX_PROJECT_CHARACTERS + 1)), /characters/);
  assert.throws(() => decodeProject('\u0800'.repeat(Math.floor(MAX_PROJECT_BYTES / 3) + 1)), /UTF-8 bytes/);
  assert.throws(() => decodeProject('['.repeat(PROJECT_LIMITS.depth + 1) + ']'.repeat(PROJECT_LIMITS.depth + 1)), /nesting/);
  const p = editable(); p.source.originalSource = 'x'.repeat(PROJECT_LIMITS.originalSource);
  assert.equal(decodeProject(encodeProject(p)).source.originalSource.length, PROJECT_LIMITS.originalSource);
  p.source.originalSource += 'x';
  assert.throws(() => encodeProject(p), /originalSource:.*characters/);
  reject(p => { p.document.scene.description = 'x'.repeat(PROJECT_LIMITS.text + 1); }, /description:.*characters/);
  reject(p => { const ring = p.document.weightedBindings[0].parts[0].contours[0]; while (ring.length <= PROJECT_LIMITS.samplesPerBinding) ring.push(ring[0]); }, /1024/);
});

test('command budgets are cumulative across otherwise individually bounded paths', () => {
  const p = editable(), commands = Array.from({ length: Math.floor(PROJECT_LIMITS.commands / 2) + 1 }, () => ({ type: 'M', x: 0, y: 0 }));
  p.document.scene.root.children[0].commands = commands;
  p.document.scene.root.children[1].commands = commands;
  p.document.scene.clipPaths = [];
  for (const node of p.document.scene.root.children) node.clipPath = null;
  assert.throws(() => decodeProject(JSON.stringify(p)), /Cumulative path command budget/);
});

test('global topology work is bounded across individually valid 1024-sample bindings', () => {
  const p = editable(), template = p.document.scene.root.children[0], weighted = p.document.weightedBindings[0];
  p.document.bindings = []; p.document.scene.root.children = []; p.document.weightedBindings = []; p.editor.selection = [];
  const ring = Array.from({ length: PROJECT_LIMITS.samplesPerBinding }, (_, i) => ({
    point: { x: Math.cos(i * 2 * Math.PI / PROJECT_LIMITS.samplesPerBinding) * 100, y: Math.sin(i * 2 * Math.PI / PROJECT_LIMITS.samplesPerBinding) * 100 },
    influences: [{ bone: 0, weight: 1 }],
  }));
  const count = Math.floor(PROJECT_LIMITS.topologyWork / (ring.length * ring.length)) + 1;
  for (let i = 0; i < count; i++) {
    const nodeId = `work-${i}`;
    p.document.scene.root.children.push({ ...template, id: nodeId }); p.document.ids.usedNodeIds.push(nodeId);
    p.document.weightedBindings.push({ ...weighted, nodeId, parts: [{ fill: '#f80', opacity: 1, contours: [ring] }] });
  }
  assert.throws(() => decodeProject(JSON.stringify(p)), /Cumulative quadratic topology work/);
});
