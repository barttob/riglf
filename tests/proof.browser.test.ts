import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startProofServer } from '../scripts/proof.ts';

// Only the step-02 surface and its standalone SVG output; no application-wide suite.
test('shared geometry proof passes raster fidelity and independently plays SVG without a player', {timeout:30000}, async () => {
  const server = await startProofServer();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
    const page = await browser.newPage({viewport:{width:1200,height:1000},deviceScaleFactor:1});
    const errors: string[] = [];
    page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#status').filter({hasText:'Shared geometry'}).waitFor();
    await page.locator('#bend').fill('90');
    await page.locator('#angle-value').filter({hasText:'90°'}).waitFor();
    await page.locator('#scale').selectOption('3');
    assert.equal(await page.locator('#webgl').getAttribute('width'),'1560');
    assert.equal(await page.locator('#webgl').getAttribute('height'),'840');
    const webglAtBend = await page.locator('#webgl').screenshot();
    await page.locator('#bend').fill('0');
    const webglAtRest = await page.locator('#webgl').screenshot();
    assert.notDeepEqual(webglAtBend,webglAtRest);
    await page.locator('#quality').selectOption('draft');
    await page.locator('#play').click();
    await page.waitForFunction(() => Number((document.getElementById('bend') as HTMLInputElement).value) > 5);
    await page.locator('#play').click();
    await page.locator('#verify').click();
    await page.locator('#results[data-passed]').waitFor();
    const report = JSON.parse((await page.locator('#results').textContent())!);
    await writeFile('.proof/fidelity.json',JSON.stringify(report,null,2)+'\n');
    assert.equal(report.passed,true,JSON.stringify(report));
    assert.equal(report.holeChecks,32);
    assert.equal(report.comparisons.length,22);
    console.log('Fidelity report: '+JSON.stringify(report));
    await page.screenshot({path:'.proof/proof.png',fullPage:true});

    const motionUrl = await page.locator('#open-motion').getAttribute('href');
    assert.ok(motionUrl?.startsWith('blob:'));
    const xmlReport = await page.evaluate(async url => {
      const text = await (await fetch(url!)).text();
      const doc = new DOMParser().parseFromString(text,'image/svg+xml');
      return {text,parseErrors:doc.querySelectorAll('parsererror').length,animations:doc.querySelectorAll('animate').length,
        unsafe:doc.querySelectorAll('script,image,use,foreignObject,[href]').length,
        frames:[...doc.querySelectorAll('animate')].map(a => a.getAttribute('values')!.split(';').length)};
    },motionUrl);
    const {text,...structure} = xmlReport;
    assert.deepEqual(structure,{parseErrors:0,animations:2,unsafe:0,frames:[121,121]});
    const svgPage = await browser.newPage({javaScriptEnabled:false,viewport:{width:800,height:500}});
    await svgPage.route('**/standalone-proof.svg',route => route.fulfill({contentType:'image/svg+xml',body:text}));
    await svgPage.goto(new URL('/standalone-proof.svg',server.url).href);
    // Native SMIL changes the arm's geometry even with page JavaScript disabled.
    const arm = svgPage.locator('path').nth(1);
    const initial = await arm.boundingBox();
    assert.ok(initial);
    // Page RAF polling is suppressed when scripts are disabled; sample native layout from the host.
    let animated = initial;
    for (let attempt = 0;attempt < 30 && Math.abs(animated.height-initial.height) <= 20;attempt++) {
      await delay(50);
      const box = await arm.boundingBox();
      assert.ok(box);
      animated = box;
    }
    assert.ok(animated && Math.abs(animated.height-initial.height) > 20);
    await svgPage.screenshot({path:'.proof/animation.png'});
    assert.deepEqual(errors,[]);
    await svgPage.close();
  } finally {
    await browser?.close();
    await server.close();
  }
});
