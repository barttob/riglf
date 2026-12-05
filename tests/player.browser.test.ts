import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { encodeProject } from '../src/project/codec.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY } from '../src/math/affine.ts';
import { createWeightedBinding } from '../src/rig/weighted.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { PathNode, SceneClipPath } from '../src/scene/types.ts';
import { armProject } from '../scripts/arm-asset.ts';
import { startPlayerServer } from '../scripts/player.ts';

type Pixel = [number, number, number, number];
// Artboard point → canvas pixel under the default centered contain fit (scene 320×240).
async function pixel(page: Page, x: number, y: number): Promise<Pixel> {
  return page.evaluate(({ x, y }) => {
    const canvas = document.getElementById('canvas') as HTMLCanvasElement;
    const s = Math.min(canvas.width / 320, canvas.height / 240);
    const px = Math.round((canvas.width - 320 * s) / 2 + x * s), py = Math.round((canvas.height - 240 * s) / 2 + y * s);
    return [...canvas.getContext('2d')!.getImageData(px, py, 1, 1).data] as Pixel;
  }, { x, y });
}
const call = (page: Page, script: string): Promise<unknown> => page.evaluate(`(() => { const p = riglfPlayer(); ${script} })()`);

function compositingAsset(): string {
  const project = armProject(), board = project.artboards[0]!, doc = board.document;
  const [marker, arm] = doc.scene.root.children as readonly PathNode[];
  const weighted = { ...arm!, opacity: 0.5, paint: { ...arm!.paint, fill: '#f00', stroke: '#00f', strokeWidth: 8 } };
  const shape = (path: string, clipRule: 'evenodd' | 'nonzero' = 'evenodd') =>
    ({ commands: parsePath(path), transform: IDENTITY, clipRule, visible: true });
  const union: SceneClipPath = { id: 'clip-0', sourceId: 'union', display: true, units: 'userSpaceOnUse', transform: IDENTITY, shapes: [
    shape('M10 10H90V80H10Z M20 20H40V60H20Z'),
    shape('M50 10H130V80H50Z'),
    shape('M120 10V80H150V10Z', 'nonzero'),
  ] };
  const scene = { ...doc.scene, clipPaths: [union, { ...union, id: 'clip-1', sourceId: 'hidden', display: false }], root: {
    ...doc.scene.root, children: [
      { ...marker!, opacity: 1, clipPath: union.id, commands: parsePath('M0 0H180V85H0Z') },
      weighted,
      { ...marker!, id: 'node-2', opacity: 1, clipPath: 'clip-1', commands: parsePath('M-90 140H110V200H-90Z') },
    ],
  } };
  return encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: {
    ...doc, scene, clips: [], bindings: [], weightedBindings: [createWeightedBinding(weighted, IDENTITY, doc.rig, 4)],
  } }] }));
}

test('standalone player plays, seeks, resizes, handles errors and cleans up', { timeout: 60000 }, async () => {
  const server = await startPlayerServer();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 2 });
    const errors: string[] = [], requests: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => requests.push(request.url()));
    await page.goto(server.url);
    await page.locator('#status').filter({ hasText: 'Weighted arm' }).waitFor();
    // No editor bundle, React or third-party requests.
    assert.ok(requests.every(url => url.startsWith(server.url.replace('/player/', '')) && !url.includes('editor')), requests.join('\n'));

    // Pixel ratio: backing store = CSS size × DPR.
    const size = () => page.evaluate(() => { const c = document.getElementById('canvas') as HTMLCanvasElement;
      const r = c.getBoundingClientRect(); return { w: c.width, h: c.height, cw: r.width, ch: r.height }; });
    let s = await size();
    assert.equal(s.w, Math.round(s.cw * 2)); assert.equal(s.h, Math.round(s.ch * 2));

    // Playback advances time.
    const t0 = Number(await call(page, 'return p.time;'));
    await page.waitForFunction(t => (globalThis as unknown as { riglfPlayer(): { time: number } }).riglfPlayer().time > t + 0.2, t0);
    assert.equal(await call(page, 'return p.playing;'), true);

    // Seeking reproduces the shared-evaluator pose: rest arm, then elbow bent −60° at t=1.
    await call(page, 'p.pause(); p.seek(0);');
    assert.deepEqual(await pixel(page, 2, 2), [0, 0, 0, 0], 'transparent background');
    assert.deepEqual(await pixel(page, 100, 110), [217, 130, 91, 255], 'weighted upper arm');
    assert.equal((await pixel(page, 200, 110))[3], 255, 'straight forearm');
    await call(page, 'p.seek(1);');
    assert.equal((await pixel(page, 200, 110))[3], 0, 'forearm left its rest position');
    // Forearm midpoint after rotating (180,110) by −60° about the elbow (140,110).
    assert.equal((await pixel(page, 140 + 40 * Math.cos(Math.PI / 3), 110 - 40 * Math.sin(Math.PI / 3)))[3], 255);
    // Rigid hand follows: its origin (220,110) maps to (180, 110 − 80 sin 60°); sample 12 units into the hand.
    const hx = 180 + 12 * Math.cos(Math.PI / 3), hy = 110 - 80 * Math.sin(Math.PI / 3) - 12 * Math.sin(Math.PI / 3);
    assert.equal((await pixel(page, hx, hy))[3], 255, 'rigid hand');
    const opaqueMarker = (await pixel(page, 30, 30))[3];
    await call(page, 'p.seek(0);');
    assert.ok((await pixel(page, 30, 30))[3] < opaqueMarker, 'animated opacity');

    // Loop wraps, play-once clamps and stops at the final frame.
    assert.equal(await call(page, 'p.seek(2.5); return p.time;'), 0.5);
    assert.equal(await call(page, 'p.setLoop(false); p.seek(5); return p.time;'), 2);
    await call(page, 'p.seek(1.9); p.setSpeed(2); p.play();');
    await page.waitForFunction(() => !(globalThis as unknown as { riglfPlayer(): { playing: boolean } }).riglfPlayer().playing);
    assert.equal(await call(page, 'return p.time;'), 2);

    // Resize: observed layout changes and explicit resize both rebuild the backing store.
    await page.setViewportSize({ width: 600, height: 500 });
    await page.waitForFunction(w => (document.getElementById('canvas') as HTMLCanvasElement).width < w, s.w);
    s = await size();
    assert.equal(s.w, Math.round(s.cw * 2));
    await call(page, 'p.resize(200, 150);');
    s = await size();
    assert.deepEqual([s.w, s.h], [400, 300]);
    await call(page, 'p.seek(0);');
    assert.deepEqual(await pixel(page, 100, 110), [217, 130, 91, 255], 'redrawn after resize');
    await page.screenshot({ path: '.proof/player.png' });

    // Cleanup: playback stops, canvas clears, the instance refuses reuse.
    await call(page, 'p.setLoop(true); p.play(); p.destroy(); p.destroy();');
    assert.equal(await call(page, 'return p.playing;'), false);
    const frozen = await call(page, 'return p.time;');
    await page.waitForTimeout(150);
    assert.equal(await call(page, 'return p.time;'), frozen);
    assert.deepEqual(await pixel(page, 100, 110), [0, 0, 0, 0]);
    assert.match(String(await call(page, 'try { p.seek(0); } catch (e) { return e.message; }')), /destroyed/);
    assert.deepEqual(errors, []);

    // Load errors are reported, not drawn.
    await page.goto(server.url + '?src=missing.json');
    await page.locator('#status[data-error]').filter({ hasText: /HTTP 404/ }).waitFor();
    await page.route('**/project.json', route => route.fulfill({ contentType: 'application/json', body: encodeProject(armProject()) }));
    await page.goto(server.url + '?src=project.json');
    await page.locator('#status[data-error]').filter({ hasText: 'Invalid animation asset: $.format' }).waitFor();
    assert.equal(await call(page, 'return p;'), null);
    assert.deepEqual(errors, []);

    const renderPage = await browser.newPage();
    const renderErrors: string[] = [];
    renderPage.on('pageerror', error => renderErrors.push(error.message));
    await renderPage.goto(new URL('/README.md', server.url).href);
    const rendering = await renderPage.evaluate(async source => {
      const path = '/packages/player/dist/index.js';
      const { AnimationPlayer } = await import(path) as typeof import('../src/player/index.ts');
      const canvas = document.createElement('canvas');
      canvas.style.cssText = 'display:block;width:480px;height:240px';
      document.body.prepend(canvas);
      const ctx = canvas.getContext('2d')!;
      const originalFill = ctx.fill;
      ctx.fill = () => { throw new Error('test paint failure'); };
      let rejected = '';
      try {
        await AnimationPlayer.load({ canvas, source, autoplay: false, background: '#fff' });
      } catch (error) { rejected = (error as Error).message; }
      ctx.fill = originalFill;
      const read = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];
      const failedAlpha = read(2, 2)[3];

      const player = await AnimationPlayer.load({ canvas, source, autoplay: false });
      const result = {
        rejected, failedAlpha,
        hole: read(110, 40)[3],
        union: [read(140, 40)[3], read(205, 40)[3]],
        weighted: read(180, 97),
        insideArtboard: read(85, 150)[3],
        letterbox: read(40, 150)[3],
      };
      player.destroy();
      return result;
    }, compositingAsset());
    assert.match(rendering.rejected, /Could not draw the initial animation frame.*test paint failure/);
    assert.equal(rendering.failedAlpha, 0, 'failed load clears even a partially painted background');
    assert.equal(rendering.hole, 0, 'each clip shape uses its own fill rule');
    assert.deepEqual(rendering.union, [255, 255], 'overlaps remain visible with either winding');
    assert.deepEqual(rendering.weighted, [0, 0, 255, 128], 'weighted fill and stroke composite before node opacity');
    assert.equal(rendering.insideArtboard, 255, 'hidden clip definition leaves artwork visible');
    assert.equal(rendering.letterbox, 0, 'artwork outside the artboard stays out of the letterbox');
    assert.deepEqual(renderErrors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
