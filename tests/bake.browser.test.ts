import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { armAssetJson } from '../scripts/arm-asset.ts';
import { bakeAnimatedSvg, bakePosterSvg } from '../src/export/bake.ts';
import { decodeRuntimeAsset } from '../src/runtime/asset.ts';

const asset = decodeRuntimeAsset(armAssetJson());
const loop = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, idPrefix: 'loop' });
const once = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, loop: false, idPrefix: 'once' });
// Step 19: adaptive output (fewer samples) must stay visually equivalent between its sparser samples too.
const adaptive = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 60, tolerance: 0.1, idPrefix: 'adapt' });
const poster = (time: number) => bakePosterSvg(asset, { clip: 'Bend', time, idPrefix: 'poster' });
const SCALE = 2;

/** Renders `animated` paused at `time` and the exact poster frame at `reference`, both by the same SVG
 * renderer, and returns coverage-normalized alpha error and the share of common opaque pixels differing > 3 RGB levels. */
async function compare(page: Page, animated: string, time: number, reference: number): Promise<{ alpha: number; rgb: number }> {
  await page.evaluate(({ animated, still, time, scale }) => {
    const host = document.getElementById('host')!;
    host.innerHTML = '';
    for (const markup of [animated, still]) {
      const svg = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement as unknown as SVGSVGElement;
      svg.setAttribute('width', String(320 * scale)); svg.setAttribute('height', String(240 * scale));
      host.append(document.importNode(svg, true));
    }
    const live = host.firstElementChild as SVGSVGElement;
    live.pauseAnimations();
    live.setCurrentTime(time);
  }, { animated, still: poster(reference), time, scale: SCALE });
  // Two frames so paused SMIL state is painted; the ES2023 lib target lacks Promise.withResolvers.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const [a, b] = await Promise.all([0, 1].map(i => page.locator('#host svg').nth(i).screenshot({ omitBackground: true })));
  if (!a || !b) throw new Error('Missing screenshot');
  return page.evaluate(async ([a, b]) => {
    const pixels = async (base64: string) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    };
    const [p, q] = [await pixels(a!), await pixels(b!)];
    let diff = 0, cover = 0, common = 0, off = 0;
    for (let i = 0; i < p.length; i += 4) {
      diff += Math.abs(p[i + 3]! - q[i + 3]!); cover += Math.max(p[i + 3]!, q[i + 3]!);
      if (p[i + 3] === 255 && q[i + 3] === 255) {
        common++;
        if (Math.max(Math.abs(p[i]! - q[i]!), Math.abs(p[i + 1]! - q[i + 1]!), Math.abs(p[i + 2]! - q[i + 2]!)) > 3) off++;
      }
    }
    return { alpha: diff / cover, rgb: off / common };
  }, [a.toString('base64'), b.toString('base64')]);
}

test('baked SVG matches exact frames at and between samples, at the loop boundary and the play-once end', { timeout: 60000 }, async () => {
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
    await page.setContent('<!doctype html><body style="margin:0;background:transparent"><div id="host"></div></body>');
    const report: Record<string, { alpha: number; rgb: number }> = {};
    const cases: [string, string, number, number, number][] = [
      // label, document, animation time, reference clip time, max alpha error
      ['sample 1.0 s', loop, 1, 1, 0.005],
      ['between samples 0.5167 s', loop, 0.5 + 1 / 60, 0.5 + 1 / 60, 0.025],
      ['between samples 1.35 s', loop, 1.35, 1.35, 0.025],
      ['before loop end 1.99 s', loop, 1.99, 1.99, 0.025],
      ['loop boundary 2.0 s → 0', loop, 2, 0, 0.005],
      ['second iteration 2.5167 s', loop, 2.5 + 1 / 60, 0.5 + 1 / 60, 0.025],
      ['play-once 1.0167 s', once, 1 + 1 / 60, 1 + 1 / 60, 0.025],
      ['play-once final frame 3 s', once, 3, 2, 0.005],
      ['adaptive between samples 0.37 s', adaptive, 0.37, 0.37, 0.025],
      ['adaptive between samples 1.23 s', adaptive, 1.23, 1.23, 0.025],
      ['adaptive before loop end 1.99 s', adaptive, 1.99, 1.99, 0.025],
      ['adaptive loop boundary 2.0 s → 0', adaptive, 2, 0, 0.005],
    ];
    for (const [label, svg, time, reference, limit] of cases) {
      const result = await compare(page, svg, time, reference);
      report[label] = result;
      assert.ok(result.alpha <= limit, `${label}: alpha ${result.alpha}`);
      // Between samples, interpolated edges legitimately shift inside opaque overlaps (hand stroke over arm).
      assert.ok(result.rgb <= limit, `${label}: rgb ${result.rgb}`);
    }
    // Sanity: the metric does detect pose differences.
    assert.ok((await compare(page, loop, 1, 0)).alpha > 0.05);
    await mkdir('.proof', { recursive: true });
    await writeFile('.proof/bake-fidelity.json', JSON.stringify(report, null, 2) + '\n');

    // Two inline instances coexist: prefixed IDs never collide.
    await page.setContent(`<!doctype html><body>${loop}${once}</body>`);
    assert.equal(await page.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(e => e.id); return ids.length === new Set(ids).size; }), true);

    // Standalone file: valid XML, no active or external content, animates with JavaScript disabled.
    await writeFile('.proof/arm-bend.svg', loop);
    await writeFile('.proof/arm-poster.svg', poster(0));
    const svgPage = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 400, height: 300 } });
    await svgPage.route('http://riglf.test/arm.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: loop }));
    const requests: string[] = [];
    svgPage.on('request', request => requests.push(request.url()));
    await svgPage.goto('http://riglf.test/arm.svg');
    const structure = await page.evaluate(text => {
      const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
      return { errors: doc.querySelectorAll('parsererror').length, unsafe: doc.querySelectorAll('script,image,use,foreignObject,style,[href]').length };
    }, loop);
    assert.deepEqual(structure, { errors: 0, unsafe: 0 });
    const forearm = svgPage.locator('svg > g > g path').first();
    const first = await forearm.boundingBox();
    await svgPage.waitForTimeout(700);
    const later = await forearm.boundingBox();
    assert.notDeepEqual(first, later, 'native SMIL deforms the arm');
    assert.deepEqual(requests, ['http://riglf.test/arm.svg']);
    await svgPage.screenshot({ path: '.proof/bake-standalone.png' });
    console.log('Bake fidelity: ' + JSON.stringify(report));
  } finally {
    await browser?.close();
  }
});
