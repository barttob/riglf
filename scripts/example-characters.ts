import { build } from 'esbuild';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export const CHARACTER_PROJECT_PATH = 'examples/assets/characters.riglf-project.json';

interface LimbPlan {
  /** Bone (by name) that otherwise-unassigned art follows rigidly, e.g. eyes on a body without a guide target. */
  readonly body: string;
  /** Element source ID → the bone names of that limb only. */
  readonly limbs?: Readonly<Record<string, readonly string[]>>;
  /** Guide attachments removed first because they bind the whole character to one bone. */
  readonly detach?: readonly string[];
}
interface CharacterSource { readonly name: string; readonly plan: LimbPlan; readonly svg: string; readonly guide: string }

const range = (prefix: string, from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);
const chain = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);
/** Explicit per-limb assignments for art the rig guides leave skeleton-only. Guide targets stay as authored. */
const PLANS: Readonly<Record<string, LimbPlan>> = {
  '01-milo-paper-puppet': { body: 'spine' },
  '02-ada-soft-sleeves': { body: 'spine', limbs: {
    'left-arm': ['left-upper-arm', 'left-forearm'], 'right-arm': ['right-upper-arm', 'right-forearm'],
    'left-leg': ['left-thigh', 'left-shin'], 'right-leg': ['right-thigh', 'right-shin'] } },
  '03-bolt-nested-robot': { body: 'spine' },
  '04-luna-flow-dancer': { body: 'spine', limbs: {
    'hair-back': ['head'], 'hair-tail': ['hair-1', 'hair-2'],
    'left-arm': ['left-upper-arm', 'left-forearm'], 'right-arm': ['right-upper-arm', 'right-forearm'],
    'front-leg': ['front-thigh', 'front-shin'], 'back-leg': ['back-thigh', 'back-shin'] } },
  '05-nori-noodle': { body: 'chain-0', limbs: { '05-nori-noodle-artwork': range('chain-', 0, 7) } },
  '06-orbit-jelly': { body: 'bell', limbs: Object.fromEntries(range('tentacle-', 1, 6).map(t => [t, chain(t, 3)])) },
  '07-pip-sixlimb': { body: 'core', limbs: Object.fromEntries(range('limb-', 1, 6).map(l => [l, [`${l}-base`, `${l}-tip`]])) },
  '08-kiki-hollow': { body: 'root' },
  '09-sprout-leafling': { body: 'root', limbs: {
    ...Object.fromEntries(['back-left', 'back-right', 'front-left', 'front-right'].map(leg => [`${leg}-leg`, [`${leg}-upper`, `${leg}-lower`]])),
    tail: chain('tail', 2), 'left-leaf': chain('left-leaf', 2), 'right-leaf': chain('right-leaf', 2) } },
  '10-prism-crystal': { body: 'root' },
  '11-scribble-offset': { body: 'root', limbs: {
    'left-arm': ['left-upper-arm', 'left-forearm'], 'right-arm': ['right-upper-arm', 'right-forearm'],
    'left-leg': ['left-thigh', 'left-shin'], 'right-leg': ['right-thigh', 'right-shin'] } },
  '12-momo-manyparts': { body: 'root', detach: ['12-momo-manyparts-artwork'],
    limbs: Object.fromEntries(range('tentacle-', 1, 8).map(t => [t, chain(t, 3)])) },
};
declare global { interface Window { RiglfCharacters: { buildProject(characters: readonly CharacterSource[]): string } } }

// Runs in the browser: the importer needs a DOM. Every step uses the same document commands as the editor
// (import → Import rig guide → Animate → create clip → set keys), so the result is an ordinary editable project.
const harness = String.raw`
import { importSvg } from './src/import/svg.ts';
import { ArtworkDocument } from './src/editor/document.ts';
import { ArtworkWorkspace, defaultEditor } from './src/editor/workspace.ts';
import { animationDefaults } from './src/animation/authoring.ts';
import { encodeProject } from './src/project/codec.ts';
import { evaluateRig } from './src/rig/authoring.ts';
import { evaluateRigid } from './src/rig/binding.ts';
import { pathGeometryBounds } from './src/geometry/material-gradient.ts';
import { transformPoint } from './src/math/affine.ts';
import { compileRuntimeAsset, evaluateRuntimeClip } from './src/runtime/asset.ts';

function segmentDistance(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
// Binds the art the guide left skeleton-only, strictly per limb. plan.limbs maps an element source ID to the bone
// names of its own limb; every path under that element binds only to those bones: automatic weights restricted to
// them when the path spans two or more of their midpoints (so it bends), otherwise rigidly to the nearest one.
// No other bone influences it, so moving one limb never drags or stretches its neighbours. Paths covered by neither
// a guide attachment nor a plan entry follow plan.body rigidly. plan.detach lists guide attachments that would bind a
// whole character to one bone (Momo's artwork group) and are removed first so each part can follow its own limb.
function bindLimbs(doc, plan) {
  const boneByName = new Map(doc.rig.bones.map(bone => [bone.name, bone.id]));
  const boneIds = names => names.map(name => {
    const id = boneByName.get(name);
    if (!id) throw new Error('Unknown bone in example plan: ' + name);
    return id;
  });
  const parents = new Map(), paths = [], bySource = new Map();
  const visit = (node, parent) => {
    parents.set(node.id, parent);
    if (node.sourceId) bySource.set(node.sourceId, node.id);
    if (node.kind === 'group') node.children.forEach(child => visit(child, node.id)); else paths.push(node.id);
  };
  visit(doc.scene.root, null);
  for (const source of plan.detach ?? []) {
    doc.select([bySource.get(source)]);
    if (!doc.unbindRigid()) throw new Error('Expected a guide attachment on ' + source);
  }
  const limbs = new Map(Object.entries(plan.limbs ?? {}).map(([source, names]) => {
    const id = bySource.get(source);
    if (!id) throw new Error('Unknown element in example plan: ' + source);
    return [id, boneIds(names)];
  }));
  const body = boneIds([plan.body])[0];
  const segments = new Map(evaluateRig(doc.rig, 'setup').map(bone => {
    const start = { x: bone.world[4], y: bone.world[5] }, end = transformPoint(bone.world, { x: bone.length, y: 0 });
    return [bone.id, { start, end, mid: { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 } }];
  }));
  for (const id of paths) {
    // The closest ancestor-or-self that is either guide-attached or planned decides.
    let owner = null;
    for (let at = id; at !== null && owner === null; at = parents.get(at)) {
      if (doc.bindings.has(at) || doc.weightedBindings.has(at)) owner = 'guide';
      else if (limbs.has(at)) owner = limbs.get(at);
    }
    if (owner === 'guide') continue;
    const candidates = owner ?? [body];
    const node = doc.nodes.get(id), world = evaluateRigid(doc.scene, doc.rig, doc.bindings, 'setup').world(id);
    const box = pathGeometryBounds(node.commands);
    const corners = [[box.x, box.y], [box.x + box.width, box.y], [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]].map(([x, y]) => transformPoint(world, { x, y }));
    const minX = Math.min(...corners.map(p => p.x)), maxX = Math.max(...corners.map(p => p.x));
    const minY = Math.min(...corners.map(p => p.y)), maxY = Math.max(...corners.map(p => p.y));
    const inside = candidates.filter(bone => { const m = segments.get(bone).mid; return m.x >= minX && m.x <= maxX && m.y >= minY && m.y <= maxY; });
    // A shape bends with its limb when it covers two bone midpoints or is about as long as the limb itself; small
    // details (suckers, tips) stay rigid on their nearest bone.
    const limbLength = candidates.reduce((sum, bone) => sum + Math.hypot(segments.get(bone).end.x - segments.get(bone).start.x, segments.get(bone).end.y - segments.get(bone).start.y), 0);
    doc.select([id]);
    if (candidates.length >= 2 && (inside.length >= 2 || Math.hypot(maxX - minX, maxY - minY) >= 0.6 * limbLength)) {
      try {
        if (doc.bindWeighted(6)) {
          const range = Math.hypot(maxX - minX, maxY - minY);
          doc.applyAutomaticWeights(id, { preset: 'balanced', bones: candidates.map(boneId => ({ boneId, range, softness: 1 })) }, 6, false);
          continue;
        }
      } catch { /* clipped or otherwise unweightable: rigid below */ }
    }
    const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    const distance = bone => segmentDistance(center, segments.get(bone).start, segments.get(bone).end);
    doc.bindRigid(candidates.reduce((best, bone) => distance(bone) < distance(best) ? bone : best));
  }
  doc.select([]);
}

const DEG = Math.PI / 180;
const EASE = { kind: 'cubic', x1: 0.42, y1: 0, x2: 0.58, y2: 1 };
const SNAP = { kind: 'cubic', x1: 0.2, y1: 0.9, x2: 0.3, y2: 1 };   // fast attack, soft settle
const ANTICIPATE = { kind: 'cubic', x1: 0.6, y1: 0, x2: 0.9, y2: 0.4 };
const round = value => Math.round(value * 1e6) / 1e6;
// Deterministic per-name pseudo-random in [0,1): the build must be reproducible byte for byte.
function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}
function role(name, depth) {
  if (depth === 0) return 'root';
  if (/head|neck/i.test(name)) return 'head';
  if (/spine|torso|body|chest|hip|pelvis|core|bell|mantle/i.test(name)) return 'body';
  if (/leg|thigh|shin|foot|knee/i.test(name)) return 'leg';
  if (/arm|hand|wrist|elbow|sleeve|shoulder/i.test(name)) return 'arm';
  return 'limb';  // tails, tentacles, leaves, antennae
}
const side = name => /left|(^|[-_])l([-_]|$)/i.test(name) ? -1 : /right|(^|[-_])r([-_]|$)/i.test(name) ? 1 : 0;
// A looping sum of sines sampled into linear keys: seamless at the loop point, any phase per bone.
function oscillation(base, duration, parts, samplesPerCycle = 12) {
  const cycles = Math.max(...parts.map(part => part.cycles));
  const count = samplesPerCycle * cycles, keys = [];
  for (let k = 0; k <= count; k++) {
    const t = duration * k / count;
    let value = base;
    for (const part of parts) value += part.amplitude * Math.sin(2 * Math.PI * (part.cycles * t / duration + part.phase));
    keys.push({ time: round(t), value: round(value) });
  }
  return keys;
}

/** Idle: every bone breathes on its own phase and rate. Phase lags down each chain (follow-through), left and
 * right sides run in opposition, limbs mix a second harmonic, and the root bobs and sways on different rates. */
function idleTracks(doc, defaults, depth, chainOf, duration, seed, gain) {
  const tracks = [];
  for (const bone of doc.rig.bones) {
    const d = depth.get(bone.id), base = defaults[bone.id], kind = role(bone.name, d), r = hash(seed + bone.name);
    if (kind === 'root') {
      tracks.push({ target: 'bone', id: bone.id, property: 'y', keys: oscillation(base.y, duration, [{ amplitude: 5, cycles: 2, phase: 0.25 }]) });
      tracks.push({ target: 'bone', id: bone.id, property: 'x', keys: oscillation(base.x, duration, [{ amplitude: 3, cycles: 1, phase: r }]) });
      continue;
    }
    const amplitude = { head: 5, body: 3, leg: 4, arm: 10, limb: 14 }[kind] * (0.75 + 0.5 * r) * DEG * gain;
    const chainPhase = hash(seed + chainOf.get(bone.id)), lag = 0.09 * d;
    const phase = chainPhase + lag + (side(bone.name) < 0 ? 0.5 : 0);
    const parts = [{ amplitude, cycles: 1, phase }];
    if (kind === 'limb') parts.push({ amplitude: amplitude * 0.35, cycles: 3, phase: phase * 2 });
    if (kind === 'head') parts.push({ amplitude: amplitude * 0.4, cycles: 2, phase: r });
    tracks.push({ target: 'bone', id: bone.id, property: 'rotation', keys: oscillation(base.rotation, duration, parts) });
  }
  return tracks;
}

/** Action: anticipation, a fast cubic strike, overlapping settle. The first bone of each arm leads a big swing,
 * chains curl in one direction (curls stay fold-free on weighted art; alternating kinks fold), the body leans and
 * the root dips and hops, all returning exactly to rest at the end. */
function actionTracks(doc, defaults, depth, chainOf, duration, seed, gain) {
  const tracks = [], byId = new Map(doc.rig.bones.map(bone => [bone.id, bone])), chainLength = new Map();
  for (const bone of doc.rig.bones) chainLength.set(chainOf.get(bone.id), (chainLength.get(chainOf.get(bone.id)) ?? 0) + 1);
  for (const bone of doc.rig.bones) {
    const d = depth.get(bone.id), base = defaults[bone.id], kind = role(bone.name, d), r = hash(seed + 'action' + bone.name);
    const parent = bone.parentId === null ? null : byId.get(bone.parentId);
    const leads = !parent || role(parent.name, depth.get(parent.id)) !== kind;
    if (kind === 'root') {
      tracks.push({ target: 'bone', id: bone.id, property: 'y', keys: [
        { time: 0, value: base.y, easing: ANTICIPATE }, { time: 0.35, value: round(base.y + 8 * gain), easing: SNAP },
        { time: 0.7, value: round(base.y - 22 * gain), easing: EASE }, { time: 1.05, value: round(base.y + 4 * gain), easing: EASE },
        { time: 1.4, value: base.y } ] });
      continue;
    }
    // Limb chains curl ≤ ~36° in total however many bones they have; tighter curls fold weighted art (hair, tails).
    const limb = Math.min(12, 36 / chainLength.get(chainOf.get(bone.id)));
    const big = (kind === 'arm' ? (leads ? 40 : 18) : { head: 7, body: 5, leg: 7, limb }[kind]) * (0.8 + 0.4 * r) * DEG * gain;
    const dir = side(bone.name) || (hash(seed + chainOf.get(bone.id)) < 0.5 ? -1 : 1);
    const delay = Math.min(0.5, 0.06 * d + 0.12 * hash(seed + chainOf.get(bone.id)));
    const at = t => round(Math.min(duration, t + delay));
    tracks.push({ target: 'bone', id: bone.id, property: 'rotation', keys: [
      { time: 0, value: base.rotation, easing: ANTICIPATE },
      { time: at(0.3), value: round(base.rotation - dir * big * 0.25), easing: SNAP },
      { time: at(0.65), value: round(base.rotation + dir * big), easing: EASE },
      { time: at(1.0), value: round(base.rotation + dir * big * 0.55), easing: EASE },
      { time: at(1.3), value: round(base.rotation + dir * big * 0.9), easing: EASE },
      { time: at(1.8), value: round(base.rotation - dir * big * 0.08), easing: EASE },
      { time: duration, value: base.rotation } ] });
  }
  return tracks;
}

/** Stepped opacity blinks on eye/pupil artwork, at character-specific irregular times. */
function blinkTracks(doc, duration, seed) {
  const eyes = [...doc.nodes.values()].filter(node => node.kind === 'path' && /pupil|iris|eye/i.test(node.name) && !/brow|lid|white|lash/i.test(node.name));
  const first = round(duration * (0.25 + 0.3 * hash(seed + 'blink'))), second = round(Math.min(duration - 0.3, first + 0.28));
  return eyes.map(node => ({ target: 'artwork', id: node.id, property: 'opacity', keys: [
    { time: 0, value: node.opacity, easing: 'stepped' }, { time: first, value: 0, easing: 'stepped' },
    { time: round(first + 0.1), value: node.opacity, easing: 'stepped' }, { time: second, value: 0, easing: 'stepped' },
    { time: round(second + 0.08), value: node.opacity } ] }));
}

function authorClip(doc, name, duration, tracks, events) {
  if (!doc.createClip(name)) throw new Error(name + ': clip not created');
  const clip = doc.clips[doc.clips.length - 1];
  doc.setClipDuration(clip.id, duration);
  doc.setClipKeys({ ...doc.clips.find(c => c.id === clip.id), tracks }, 'Author ' + name);
  for (const event of events) doc.addClipEvent(clip.id, event);
  return clip.id;
}

/** True when any weighted part of the board reports a fold at 64 samples of any clip (the player/baker check). */
function folds(workspace, board) {
  const project = workspace.capture();
  const asset = compileRuntimeAsset({ ...project, activeArtboardId: board.id, artboards: project.artboards.filter(a => a.id === board.id) });
  const artboard = asset.artboards[0];
  for (const clip of artboard.clips) for (let k = 0; k <= 64; k++) {
    const frame = evaluateRuntimeClip(asset, artboard.id, clip.id, clip.duration * k / 64, true);
    for (const part of frame.weighted.values()) if (part.warnings.length) return true;
  }
  return false;
}

export function buildProject(characters) {
  const workspace = new ArtworkWorkspace();
  const boards = [];
  for (const character of characters) {
    const result = importSvg(character.svg);
    if (result.status !== 'ready') throw new Error(character.name + ': import blocked: ' + result.report.map(i => i.message).join('; '));
    const doc = new ArtworkDocument(result.scene);
    doc.importRigGuide(character.guide);
    bindLimbs(doc, character.plan);
    const defaults = animationDefaults(doc.scene, doc.rig).bones;
    const depth = new Map(), chainOf = new Map();
    for (const bone of doc.rig.bones) {
      const parent = bone.parentId;
      depth.set(bone.id, parent === null ? 0 : depth.get(parent) + 1);
      // Chain = the first bone below a root; every descendant shares its phase family.
      chainOf.set(bone.id, parent === null ? bone.name : depth.get(parent) === 0 ? bone.name : chainOf.get(parent));
    }
    const seed = character.name;
    // Loop lengths differ per character, so a page of them never pulses in unison.
    const idleDuration = round(2.6 + 1.4 * hash(seed));
    doc.setAnimating(true);
    const idle = authorClip(doc, 'Idle', idleDuration, [], []);
    const action = authorClip(doc, 'Action', 2.4, [], [{ time: 0.35, name: 'crouch' }, { time: 0.7, name: 'peak' }, { time: 1.4, name: 'land' }]);
    const board = workspace.add(doc, character.name, { filename: character.name + '.svg', originalSource: result.originalSource });
    // Author at full strength, then back off until no weighted part folds anywhere in either clip: the automatic
    // bindings are a heuristic, and an example must never show the fold warning.
    let gain = 1;
    for (;;) {
      const keys = (id, tracks) => doc.setClipKeys({ ...doc.clips.find(c => c.id === id), tracks }, 'Author clip');
      keys(idle, [...idleTracks(doc, defaults, depth, chainOf, idleDuration, seed, gain), ...blinkTracks(doc, idleDuration, seed)]);
      keys(action, actionTracks(doc, defaults, depth, chainOf, 2.4, seed, gain));
      if (!folds(workspace, board)) break;
      if (gain < 0.3) throw new Error(character.name + ': weighted parts fold even at gain ' + gain);
      gain = round(gain * 0.8);
    }
    boards.push({ board, clipId: idle });
  }
  for (const { board, clipId } of boards) {
    const doc = board.document;
    workspace.setEditor(board, { ...defaultEditor(), mode: 'animate',
      expanded: [doc.scene.root.id, ...doc.scene.root.children.filter(node => node.kind === 'group').map(node => node.id)],
      timeline: { clipId, seconds: 0, fps: 24, speed: 1, loop: true } });
  }
  workspace.switchTo(boards[0].board.id);
  workspace.name = 'Example characters';
  return encodeProject(workspace.capture());
}
`;

/** Builds the example project from every test_assets character and its rig guide, in Chromium. */
export async function buildCharacterProject(): Promise<string> {
  const names = (await readdir('test_assets/characters')).filter(name => name.endsWith('.svg')).sort();
  const characters: CharacterSource[] = await Promise.all(names.map(async file => {
    const name = file.slice(0, -4);
    const plan = PLANS[name];
    if (!plan) throw new Error(`No example binding plan for ${name}`);
    return { name, plan, svg: await readFile(`test_assets/characters/${file}`, 'utf8'), guide: await readFile(`test_assets/rig-guides/${name}.rig-guide.json`, 'utf8') };
  }));
  const bundle = await build({ stdin: { contents: harness, resolveDir: fileURLToPath(new URL('../', import.meta.url)), sourcefile: 'characters-harness.ts', loader: 'ts' },
    bundle: true, write: false, format: 'iife', globalName: 'RiglfCharacters', platform: 'browser', target: 'es2023', logLevel: 'warning' });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    return await page.evaluate(characters => window.RiglfCharacters.buildProject(characters), characters);
  } finally { await browser.close(); }
}
if (import.meta.main) {
  const text = await buildCharacterProject();
  await writeFile(CHARACTER_PROJECT_PATH, text);
  console.log(`Example character project written to ${CHARACTER_PROJECT_PATH} (${text.length} characters)`);
}
