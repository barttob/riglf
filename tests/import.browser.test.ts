import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { SceneNode, SvgImportResult as ImportResult } from '../src/scene/types.ts';

type ReadyResult = Extract<ImportResult, {status:'ready'}>;
interface RasterComparison {
  coverageError: number;
  opaqueColorErrors: number;
  opaquePixels: number;
  sourceCoverage: number;
}
interface ImportHarness {
  importSvg(source: string): ImportResult;
  compareSource(source: string, scale: number): Promise<RasterComparison>;
}
declare global {
  interface Window {
    RiglfImport: ImportHarness;
    __importSentinel: number;
  }
}

// The adapter is deliberately test-only: recreate DOM from safe scene fields, never
// copy attributes, original markup, IDs, or source metadata into rendered elements.
const harnessSource = String.raw`
import { importSvg } from './src/import/svg.ts';
import { pathData } from './src/import/path.ts';
import type { SceneNode, SvgScene } from './src/scene/types.ts';
export { importSvg };
const namespace = 'http://www.w3.org/2000/svg';
function sceneSvg(scene: SvgScene): string {
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('xmlns', namespace);
  svg.setAttribute('width', String(scene.width));
  svg.setAttribute('height', String(scene.height));
  svg.setAttribute('viewBox', '0 0 ' + scene.width + ' ' + scene.height);
  const defs = document.createElementNS(namespace,'defs');
  const clips = new Map<string,string>();
  for (const [index,definition] of scene.clipPaths.entries()) {
    const clip = document.createElementNS(namespace,'clipPath');
    const id = 'test-clip-'+index; clips.set(definition.id,id);
    clip.setAttribute('id',id); clip.setAttribute('clipPathUnits',definition.units);
    clip.setAttribute('transform','matrix('+definition.transform.join(' ')+')');
    if (!definition.display) clip.setAttribute('display','none');
    for (const shape of definition.shapes) {
      const path = document.createElementNS(namespace,'path');
      path.setAttribute('d',pathData(shape.commands));
      path.setAttribute('transform','matrix('+shape.transform.join(' ')+')');
      path.setAttribute('clip-rule',shape.clipRule);
      if (!shape.visible) path.setAttribute('display','none');
      clip.append(path);
    }
    defs.append(clip);
  }
  svg.append(defs);
  function append(node: SceneNode, parent: Element): void {
    const element = document.createElementNS(namespace, node.kind === 'group' ? 'g' : 'path');
    element.setAttribute('transform', 'matrix(' + node.transform.join(' ') + ')');
    element.setAttribute('opacity', String(node.opacity));
    if (node.clipPath !== null) {
      const clip = clips.get(node.clipPath);
      if (!clip) throw new Error('Unresolved normalized clip reference');
      element.setAttribute('clip-path','url(#'+clip+')');
    }
    if (!node.visible) element.setAttribute('display', 'none');
    const paint = node.paint;
    for (const [name, value] of [
      ['fill', paint.fill ?? 'none'], ['stroke', paint.stroke ?? 'none'],
      ['fill-rule', paint.fillRule], ['fill-opacity', paint.fillOpacity],
      ['stroke-opacity', paint.strokeOpacity], ['stroke-width', paint.strokeWidth],
      ['stroke-linecap', paint.lineCap], ['stroke-linejoin', paint.lineJoin],
      ['stroke-miterlimit', paint.miterLimit],
      ['stroke-dasharray', paint.dashArray.length ? paint.dashArray.join(' ') : 'none'],
      ['stroke-dashoffset', paint.dashOffset],
    ]) element.setAttribute(String(name), String(value));
    if (node.kind === 'path') element.setAttribute('d', pathData(node.commands));
    else for (const child of node.children) append(child, element);
    parent.append(element);
  }
  append(scene.root, svg);
  return new XMLSerializer().serializeToString(svg);
}
async function raster(source: string, width: number, height: number, scale: number): Promise<Uint8ClampedArray> {
  const url = URL.createObjectURL(new Blob([source], {type:'image/svg+xml'}));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D unavailable');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height).data;
  } finally {
    URL.revokeObjectURL(url);
  }
}
export async function compareSource(source: string, scale: number) {
  const result = importSvg(source);
  if (result.status !== 'ready') throw new Error(JSON.stringify(result.report));
  const scene = result.scene;
  // Supply an explicit viewport for the older viewBox-only fixtures. This does
  // not replace their authored viewBox, transforms, paint, or path geometry.
  const reference = new DOMParser().parseFromString(source, 'image/svg+xml');
  reference.documentElement.setAttribute('width', String(scene.width));
  reference.documentElement.setAttribute('height', String(scene.height));
  const [a, b] = await Promise.all([
    raster(new XMLSerializer().serializeToString(reference), scene.width, scene.height, scale),
    raster(sceneSvg(scene), scene.width, scene.height, scale),
  ]);
  let error = 0, union = 0, opaqueColorErrors = 0, opaquePixels = 0, sourceCoverage = 0;
  for (let i = 0; i < a.length; i += 4) {
    const aa = a[i + 3]!, ba = b[i + 3]!;
    error += Math.abs(aa - ba);
    union += Math.max(aa, ba);
    sourceCoverage += aa;
    if (aa === 255 && ba === 255) {
      opaquePixels++;
      if (Math.max(Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!),
        Math.abs(a[i + 2]! - b[i + 2]!)) > 3) opaqueColorErrors++;
    }
  }
  return {coverageError: union ? error / union : 1, opaqueColorErrors, opaquePixels, sourceCoverage};
}
`;

function ready(result: ImportResult): ReadyResult {
  assert.equal(result.status, 'ready', JSON.stringify(result.report));
  if (result.status !== 'ready') throw new Error('Expected ready scene');
  assert.ok(result.report.every(issue => issue.severity !== 'error'));
  return result;
}

function preorder(node: SceneNode): SceneNode[] {
  return [node, ...(node.kind === 'group' ? node.children.flatMap(preorder) : [])];
}

function nodeWithId(result: ReadyResult, sourceId: string): SceneNode {
  const node = preorder(result.scene.root).find(node => node.sourceId === sourceId);
  assert.ok(node, 'Missing source node ' + sourceId);
  return node;
}

function assertFinite(value: unknown): void {
  if (typeof value === 'number') assert.ok(Number.isFinite(value));
  else if (Array.isArray(value)) value.forEach(assertFinite);
  else if (value && typeof value === 'object') Object.values(value).forEach(assertFinite);
}

const svg = (body: string, attributes = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" ${attributes}>${body}</svg>`;
const rect = '<rect x="10" y="10" width="40" height="30"/>';
const sentinel = 'globalThis.__importSentinel=99';
const remote = 'https://svg-import.invalid/resource';

// One in-memory module and browser, no server, application UI, or persistent bundle.
test('safe SVG import preserves geometry and blocks unsupported or active content', {timeout:30000}, async t => {
  const fixture = await readFile(new URL('../fixtures/import-primitives.svg', import.meta.url), 'utf8');
  const nested = await readFile(new URL('../fixtures/nested-hole.svg', import.meta.url), 'utf8');
  const stroked = await readFile(new URL('../fixtures/stroked-arm.svg', import.meta.url), 'utf8');
  const layered = await readFile(new URL('../fixtures/tuning-fork-layered.svg',import.meta.url),'utf8');
  const bundle = await build({
    stdin: {contents:harnessSource, resolveDir:fileURLToPath(new URL('../', import.meta.url)), sourcefile:'import-browser-harness.ts', loader:'ts'},
    bundle:true, write:false, format:'iife', globalName:'RiglfImport', platform:'browser', target:'es2023',
  });
  const output = bundle.outputFiles[0];
  assert.ok(output);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({viewport:{width:800,height:600}, deviceScaleFactor:1});
    const requests: string[] = [];
    await context.route('**/*', async route => {
      requests.push(route.request().url());
      await route.abort();
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addScriptTag({content:output.text});
    await page.evaluate(() => { window.__importSentinel = 0; });
    const importSource = (source: string) => page.evaluate(
      source => window.RiglfImport.importSvg(source), source,
    );

    await t.test('preserves source, hierarchy, duplicate source IDs, and local effective styles', async () => {
      const first = ready(await importSource(fixture));
      assert.equal(first.originalSource, fixture);
      assert.deepEqual(await importSource(fixture), first);
      assert.equal(first.scene.width, 420);
      assert.equal(first.scene.height, 320);
      assert.deepEqual(first.scene.viewBox, {minX:-10,minY:-20,width:280,height:200});
      assert.equal(first.scene.preserveAspectRatio, 'xMidYMid meet');
      assert.equal(first.scene.title, 'Safe imported primitives and local compositing');
      assert.match(first.scene.description, /All supported shapes/);
      assert.deepEqual(first.scene.root.transform, [1.5,0,0,1.5,17,43]);
      const nodes = preorder(first.scene.root);
      assert.equal(new Set(nodes.map(node => node.id)).size, nodes.length);
      assert.ok(nodes.every(node => typeof node.id === 'string' && node.id.length > 0));
      assert.ok(nodes.every(node => typeof node.name === 'string'));
      const duplicates = nodes.filter(node => node.sourceId === 'duplicate');
      assert.equal(duplicates.length, 2);
      assert.notEqual(duplicates[0]!.id, duplicates[1]!.id);
      const paths = nodes.filter(node => node.kind === 'path');
      assert.deepEqual(paths.slice(0,8).map(node => node.sourceKind),
        ['rect','circle','ellipse','line','polyline','polygon','path','path']);
      assert.ok(paths.every(node => node.commands.length > 0));
      assertFinite(first.scene);
      assert.deepEqual(nodeWithId(first, 'paint-layer').transform, [1,0,0,1,8,5]);
      assert.equal(nodeWithId(first, 'paint-layer').paint.strokeWidth, 2);
      assert.equal(duplicates[1]!.paint.strokeWidth, 3);
      assert.equal(duplicates[1]!.paint.fillOpacity, 0.8);
      assert.equal(duplicates[1]!.paint.lineCap, 'round');
      assert.equal(nodeWithId(first, 'line').paint.lineCap, 'square');
      assert.equal(nodeWithId(first, 'polyline').paint.lineJoin, 'miter');
      assert.equal(nodeWithId(first, 'polyline').paint.miterLimit, 6);
      assert.deepEqual(nodeWithId(first, 'polyline').paint.dashArray, [7,3,2,3]);
      assert.equal(nodeWithId(first, 'polyline').paint.dashOffset, 2);
      assert.equal(nodeWithId(first, 'polygon').paint.strokeOpacity, 0.6);
      assert.equal(nodeWithId(first, 'hole').paint.fillRule, 'evenodd');
      assert.equal(nodeWithId(first, 'composite').opacity, 0.65);
      assert.equal(nodeWithId(first, 'nested-opacity').opacity, 0.5);
      assert.equal(nodeWithId(first, 'inherited-style').opacity, 1);
      assert.equal(nodeWithId(first, 'inherited-style').paint.fillOpacity, 0.75);
      assert.equal(nodeWithId(first, 'inherited-style').paint.stroke, null);
      assert.equal(nodeWithId(first, 'not-visible').visible, false);
      const colors = await page.evaluate(({actual,expected}) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        return [actual,expected].map(color => {
          context.clearRect(0,0,1,1);
          context.fillStyle = color!;
          context.fillRect(0,0,1,1);
          return [...context.getImageData(0,0,1,1).data];
        });
      }, {actual:duplicates[1]!.paint.fill,expected:'#8e44ad'});
      assert.deepEqual(colors[0], colors[1], 'inline style overrides the fill attribute');
    });

    await t.test('inline priority, currentColor, visibility overrides, winding, and source limits remain explicit', async () => {
      const source = svg('<g visibility="hidden" color="rebeccapurple"><rect id="shown" visibility="visible" width="40" height="30" fill="green" style="fill: red !important; fill: blue; stroke: currentColor"/><rect id="hidden" width="10" height="10"/></g>');
      const result = ready(await importSource(source));
      const shown = nodeWithId(result,'shown');
      assert.equal(shown.visible,true);
      assert.equal(nodeWithId(result,'hidden').visible,false);
      assert.equal(shown.paint.fill,'red');
      assert.equal(shown.paint.stroke,'rebeccapurple');
      const comparison = await page.evaluate(source =>
        window.RiglfImport.compareSource(source,2),source);
      assert.ok(comparison.coverageError <= 0.01,JSON.stringify(comparison));
      assert.equal(comparison.opaqueColorErrors,0);
      const winding = svg('<path fill-rule="nonzero" d="M5 5H70V60H5Z M20 20V40H50V20Z"/>');
      const hole = await page.evaluate(source =>
        window.RiglfImport.compareSource(source,2),winding);
      assert.ok(hole.coverageError <= 0.01,JSON.stringify(hole));
      for (const oversized of [' '.repeat(2_000_001),svg('<g>'.repeat(65)+rect+'</g>'.repeat(65)),svg('<g/>'.repeat(10_001))]) {
        const blocked = await importSource(oversized);
        assert.equal(blocked.status,'blocked');
        assert.ok(blocked.report.some(issue => issue.code === 'resource-limit'));
      }
    });

    await t.test('defaults and absolute units retain user-space stroke metrics', async () => {
      const basic = ready(await importSource(svg(rect)));
      const shape = basic.scene.root.children[0]!;
      assert.equal(shape.paint.stroke, null);
      assert.equal(shape.paint.fillRule, 'nonzero');
      assert.equal(shape.opacity, 1);
      assert.equal(shape.visible, true);
      assert.deepEqual(shape.transform, [1,0,0,1,0,0]);
      const units = ready(await importSource('<svg xmlns="http://www.w3.org/2000/svg" width="2in" height="25.4mm" viewBox="0 0 96 48"><path d="M0 10 H90" fill="none" stroke="black" stroke-width="3"/></svg>'));
      assert.ok(Math.abs(units.scene.width - 192) < 1e-8);
      assert.ok(Math.abs(units.scene.height - 96) < 1e-8);
      assert.deepEqual(units.scene.root.transform, [2,0,0,2,0,0]);
      assert.equal(units.scene.root.children[0]!.paint.strokeWidth, 3);
      for (const [unit, width] of [['px',96],['pt',72],['pc',6],['cm',2.54]] as const) {
        const result = ready(await importSource(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}${unit}" height="1in">${rect}</svg>`));
        assert.ok(Math.abs(result.scene.width - 96) < 1e-8, unit);
        assert.equal(result.scene.height, 96);
      }
    });

    await t.test('browser raster reference agrees on primitives, holes, strokes, transforms, and compositing', async () => {
      // Alpha error is normalized by painted coverage, not the mostly-empty canvas.
      // Opaque RGB uses a 3-channel-level tolerance; edge AA may differ slightly.
      const tolerances = {coverage:0.01, opaqueColorFraction:0.005};
      const sources = [
        ['primitives-meet',fixture],
        ['primitives-none',fixture.replace('xMidYMid meet','none')],
        ['primitives-aligned-meet',fixture.replace('width="420" height="320"','width="500" height="320"').replace('xMidYMid meet','xMaxYMin meet')],
        ['primitives-slice',fixture.replace('xMidYMid meet','xMidYMax slice')],
        ['nested-hole',nested],
        ['stroked-arm',stroked],
      ] as const;
      for (const [label,source] of sources) {
        for (const scale of [1,2]) {
          const comparison = await page.evaluate(({source,scale}) =>
            window.RiglfImport.compareSource(source, scale), {source,scale});
          const detail = JSON.stringify({label,scale,tolerances,...comparison});
          assert.ok(comparison.sourceCoverage > 255 * 100, detail);
          assert.ok(comparison.opaquePixels > 100, detail);
          assert.ok(comparison.coverageError <= tolerances.coverage, detail);
          assert.ok(comparison.opaqueColorErrors / comparison.opaquePixels <= tolerances.opaqueColorFraction, detail);
        }
      }
    });

    await t.test('layered SVG imports with local eye and tongue clipping and Inkscape names',async () => {
      const result = ready(await importSource(layered));
      assert.equal(result.originalSource,layered);
      assert.equal(result.report.length,0);
      assert.equal(result.scene.clipPaths.length,3);
      for (const [nodeId,clipId] of [['Left_Eye_Clip','left-eye-clip'],['Right_Eye_Clip','right-eye-clip'],['Tongue_Clip','mouth-clip']]) {
        const node = nodeWithId(result,nodeId!);
        const definition = result.scene.clipPaths.find(clip => clip.sourceId === clipId);
        assert.ok(definition);
        assert.equal(node.clipPath,definition.id);
        assert.equal(definition.units,'userSpaceOnUse');
      }
      const duplicate = ready(await importSource(layered));
      assert.deepEqual(duplicate.scene,result.scene);
      const measurements = [];
      for (const scale of [0.5,1]) {
        const comparison = await page.evaluate(({source,scale}) => window.RiglfImport.compareSource(source,scale),{source:layered,scale});
        assert.ok(comparison.coverageError <= 0.01,JSON.stringify(comparison));
        assert.ok(comparison.opaquePixels > 1000);
        assert.ok(comparison.opaqueColorErrors/comparison.opaquePixels <= 0.005,JSON.stringify(comparison));
        measurements.push({scale,...comparison});
      }
      console.log('Layered SVG fidelity: '+JSON.stringify(measurements));
    });

    await t.test('local clip units, transforms, clip-rule, inline styles, and namespaced labels preserve appearance',async () => {
      const sources = [
        svg('<defs><clipPath id="window" transform="translate(2 3)" clip-rule="evenodd"><path fill="none" d="M0 0H60V50H0Z M15 10V30H35V10Z"/><rect width="90" height="70" display="none"/></clipPath></defs><g transform="translate(5 4)" clip-path="url(&quot;#window&quot;)" app:label="Friendly layer" app:groupmode="layer"><rect id="paint" width="100" height="70" fill="red"/></g>',
          'xmlns:app="http://www.inkscape.org/namespaces/inkscape"'),
        svg(`<defs><clipPath id="window" clipPathUnits="objectBoundingBox" transform="translate(.1 .05)"><rect width=".5" height=".8" transform="translate(.05 0)"/></clipPath></defs><rect id="paint" x="10" y="10" width="90" height="60" style="fill: red; clip-path: url('#window')"/>`),
        svg('<defs><clipPath id="one"><circle cx="25" cy="25" r="20"/></clipPath></defs><g clip-path="url(#one)"><rect width="100" height="60" fill="blue"/></g>'),
        svg('<defs><clipPath id="one" display="none"><circle cx="25" cy="25" r="20"/></clipPath></defs><rect width="100" height="60" fill="blue" clip-path="url(#one)"/>'),
      ];
      for (const source of sources) {
        const result = ready(await importSource(source));
        assert.equal(result.scene.clipPaths.length,1);
        const comparison = await page.evaluate(source => window.RiglfImport.compareSource(source,2),source);
        assert.ok(comparison.coverageError <= 0.01,JSON.stringify(comparison));
        assert.ok(comparison.opaqueColorErrors/comparison.opaquePixels <= 0.005,JSON.stringify(comparison));
      }
      const label = ready(await importSource(sources[0]!));
      assert.equal(label.scene.root.children[0]!.name,'Friendly layer');
      assert.equal(label.scene.clipPaths[0]!.shapes[0]!.clipRule,'evenodd');
      assert.equal(label.scene.clipPaths[0]!.shapes[1]!.visible,false);
    });

    await t.test('unsafe or unsupported SVG blocks the complete scene without active content or requests', async () => {
      const payloads: [string,string][] = [
        ['script',svg(`<script>${sentinel}</script>${rect}`)],
        ['event attribute',svg(`<rect width="40" height="30" onload="${sentinel}"/>`)],
        ['root event',svg(rect, `onload="${sentinel}"`)],
        ['foreignObject',svg(`<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml"><img src="${remote}" onerror="${sentinel}"/></div></foreignObject>`)],
        ['stylesheet element',svg(`<style>@import url(${remote}); rect { fill: red; }</style>${rect}`)],
        ['stylesheet processing instruction',`<?xml-stylesheet type="text/css" href="${remote}"?>${svg(rect)}`],
        ['DTD',`<!DOCTYPE svg SYSTEM "${remote}">${svg(rect)}`],
        ['internal entity',`<!DOCTYPE svg [<!ENTITY size "40">]>${svg('<rect width="&size;" height="20"/>')}`],
        ['external entity',`<!DOCTYPE svg [<!ENTITY injected SYSTEM "${remote}">]>${svg('<title>&injected;</title>')}`],
        ['external href',svg(`<path d="M0 0L10 10" href="${remote}"/>`)],
        ['data href',svg('<path d="M0 0L10 10" href="data:image/svg+xml,%3Csvg/%3E"/>')],
        ['external base',svg(rect, `xml:base="${remote}"`)],
        ['paint URL',svg(`<rect width="40" height="30" fill="url(${remote})"/>`)],
        ['local paint URL',svg('<rect width="40" height="30" style="fill: url(#gradient)"/>')],
        ['data paint',svg('<rect width="40" height="30" fill="url(data:image/svg+xml,%3Csvg/%3E)"/>')],
        ['XML-encoded paint URL',svg(`<rect width="40" height="30" fill="u&#114;l(${remote})"/>`)],
        ['escaped CSS URL',svg(String.raw`<rect width="40" height="30" style="fill: u\72l(https://svg-import.invalid/resource)"/>`)],
        ['escaped CSS property',svg(String.raw`<rect width="40" height="30" style="f\69ll: red"/>`)],
        ['escaped CSS color',svg(String.raw`<rect width="40" height="30" style="fill: \72 ed"/>`)],
        ['comment-obfuscated CSS',svg('<rect width="40" height="30" style="fill: u/**/rl(https://svg-import.invalid/resource)"/>')],
        ['unknown inline property',svg('<rect width="40" height="30" style="position: absolute; fill: red"/>')],
        ['unknown attribute',svg('<rect width="40" height="30" unexpected="ignored"/>')],
        ['unknown element',svg(`<widget/>${rect}`)],
        ['prototype name constructor',svg('<constructor/>')],
        ['prototype name toString',svg('<toString/>')],
        ['prototype name __proto__',svg('<__proto__/>')],
        ['foreign namespace',svg('<custom:rect xmlns:custom="urn:untrusted" width="40" height="30"/>')],
        ['gradient',svg('<defs><linearGradient id="gradient"><stop offset="0" stop-color="red"/></linearGradient></defs>'+rect)],
        ['radial gradient',svg('<radialGradient id="gradient"/>'+rect)],
        ['missing clip reference',svg('<rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['external clip URL',svg('<rect width="40" height="30" clip-path="url(https://svg-import.invalid/clip.svg#cut)"/>')],
        ['data clip URL',svg('<rect width="40" height="30" style="clip-path: url(data:image/svg+xml,%3Csvg/%3E)"/>')],
        ['cross-document clip reference',svg('<rect width="40" height="30" clip-path="url(other.svg#clip)"/>')],
        ['wrong target type',svg('<path id="clip" d="M0 0H10V10Z"/><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['ambiguous clip target',svg('<defs><clipPath id="clip"><rect width="20" height="20"/></clipPath><clipPath id="clip"><circle r="10"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['clip target collides with artwork',svg('<defs><clipPath id="clip"><rect width="20" height="20"/></clipPath></defs><path id="clip" d="M0 0H10V10Z"/><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['self clipping',svg('<defs><clipPath id="clip" clip-path="url(#clip)"><rect width="20" height="20"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['cyclic clip references',svg('<defs><clipPath id="a" clip-path="url(#b)"><rect width="20" height="20"/></clipPath><clipPath id="b" clip-path="url(#a)"><circle r="10"/></clipPath></defs><rect width="40" height="30" clip-path="url(#a)"/>')],
        ['clip child chaining',svg('<defs><clipPath id="clip"><rect width="20" height="20" clip-path="url(#clip)"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['unsupported clip units',svg('<defs><clipPath id="clip" clipPathUnits="viewport"><rect width="20" height="20"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['unsupported clip children',svg('<defs><clipPath id="clip"><g><rect width="20" height="20"/></g></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['active clip content',svg('<defs><clipPath id="clip"><script>'+sentinel+'</script><rect width="20" height="20" onload="'+sentinel+'"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['spoofed label namespace',svg('<g xmlns:inkscape="urn:untrusted" inkscape:label="Fake">'+rect+'</g>')],
        ['mask',svg('<mask id="mask"><rect width="20" height="20"/></mask>'+rect)],
        ['mask property',svg('<rect width="40" height="30" style="mask: url(#mask)"/>')],
        ['filter',svg('<filter id="filter"><feGaussianBlur stdDeviation="2"/></filter>'+rect)],
        ['filter property',svg('<rect width="40" height="30" filter="url(#filter)"/>')],
        ['text',svg('<text x="5" y="30">Unsupported text</text>')],
        ['external image',svg(`<image width="40" height="30" href="${remote}"/>`)],
        ['data image',svg('<image width="40" height="30" href="data:image/svg+xml,%3Csvg/%3E"/>')],
        ['pattern',svg('<pattern id="tile" width="10" height="10">'+rect+'</pattern>')],
        ['use',svg(`<use href="${remote}#shape"/>`)],
        ['local use',svg('<use href="#shape"/>')],
        ['xlink use',svg(`<use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="${remote}#shape"/>`)],
        ['animate',svg('<rect width="40" height="30"><animate attributeName="x" values="0;10" dur="1s"/></rect>')],
        ['animateTransform',svg('<g><animateTransform attributeName="transform" type="rotate" values="0;90" dur="1s"/>'+rect+'</g>')],
        ['set',svg('<rect width="40" height="30"><set attributeName="fill" to="red"/></rect>')],
        ['animateMotion',svg('<rect width="40" height="30"><animateMotion path="M0 0L10 10" dur="1s"/></rect>')],
      ];
      for (const [label,source] of payloads) {
        const result = await importSource(source);
        assert.equal(result.status, 'blocked', label);
        assert.equal(result.scene, null, label);
        assert.equal(result.originalSource, source, label);
        assert.ok(result.report.some(issue => issue.severity === 'error'), label);
        for (const issue of result.report) {
          for (const field of ['code','location','message','suggestion'] as const) {
            assert.ok(issue[field].trim().length > 0, label + ': empty ' + field);
          }
        }
      }
      assert.equal(await page.evaluate(() => window.__importSentinel), 0);
      assert.deepEqual(requests, [], 'inert import must not issue resource requests');
    });

    await t.test('invalid XML, geometry, transforms, viewports, and percent units are actionable blockers', async () => {
      const invalid = [
        '', '<svg', '<svg><g></svg>', '<html/>',
        '<svg xmlns="urn:not-svg" width="120" height="80"/>',
        svg('<rect width="-1" height="20"/>'),
        svg('<circle r="-2"/>'),
        svg('<ellipse rx="3" ry="-2"/>'),
        svg('<path d="M0 0 L 10"/>'),
        svg('<path d="M0 0 X 10 20"/>'),
        svg('<path d="M0 0 A 3 3 0 2 0 10 10"/>'),
        svg('<polygon points="0 0 20 0 10"/>'),
        svg('<line x1="NaN" x2="20"/>'),
        svg('<rect width="1e999" height="20"/>'),
        svg(rect, 'viewBox="0 0 0 80"'),
        svg(rect, 'viewBox="0 0 -120 80"'),
        svg(rect, 'viewBox="0 0 120"'),
        svg(rect, 'viewBox="0 0 120 Infinity"'),
        svg(rect, 'preserveAspectRatio="not-an-alignment"'),
        svg(rect, 'transform="matrix(1 0 0 1 4)"'),
        svg(rect, 'transform="rotate(not-a-number)"'),
        svg(rect, 'transform="translate(1 2) garbage"'),
        svg('<rect width="40" height="30" transform="scale(1e999)"/>'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="80"/>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="-1" height="80"/>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="80"/>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="50%"/>',
        svg('<rect width="50%" height="20"/>'),
        svg('<circle cx="50%" r="10"/>'),
        svg('<path d="M0 0L20 20" stroke="red" stroke-width="10%"/>'),
        svg('<path d="M0 0L20 20" stroke="red" stroke-dasharray="10% 2"/>'),
        svg('<rect width="40" height="30" fill="not-a-color"/>'),
        svg('<path d="M0 0L20 20" stroke="red" stroke-width="-2"/>'),
      ];
      for (const source of invalid) {
        const result = await importSource(source);
        assert.equal(result.status, 'blocked', source);
        assert.equal(result.scene, null, source);
        assert.equal(result.originalSource, source);
        assert.ok(result.report.some(issue => issue.severity === 'error'), source);
        for (const issue of result.report) {
          assert.ok(issue.code.trim() && issue.location.trim() && issue.message.trim() && issue.suggestion.trim(), source);
        }
      }
    });
    assert.equal(await page.evaluate(() => window.__importSentinel), 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
