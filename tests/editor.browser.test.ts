import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Locator, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

async function selectAndInspect(page: Page, row: Locator, name: string): Promise<void> {
  await row.click();
  await selected(page, row, name);
}

async function selected(page: Page, row: Locator, name: string): Promise<void> {
  const id = await row.getAttribute('data-node-id');
  assert.ok(id, 'Tree rows identify normalized scene nodes');
  await page.waitForFunction(({id, name}) =>
    document.querySelector(`[role="treeitem"][data-node-id="${id}"]`)?.getAttribute('aria-selected') === 'true' &&
    document.getElementById('selection-name')?.textContent?.trim() === name, {id, name});
  assert.equal(await page.locator('#hierarchy [role="treeitem"][aria-selected="true"]').count(), 1, 'Selection is single-node, including while a report makes the workspace inert');
}

async function expandHierarchy(page: Page): Promise<void> {
  const expand = page.locator('#hierarchy').getByRole('button', {name: /^Expand /});
  for (let depth = 0; await expand.count(); depth++) {
    assert.ok(depth < 40, 'Expansion must reach a finite normalized hierarchy');
    await expand.first().click();
  }
}

async function focused(page: Page, row: Locator): Promise<void> {
  const id = await row.getAttribute('data-node-id');
  assert.ok(id);
  await page.waitForFunction(id => document.activeElement?.getAttribute('data-node-id') === id, id);
}

async function box(locator: Locator): Promise<{x: number; y: number; width: number; height: number}> {
  const bounds = await locator.boundingBox();
  assert.ok(bounds && bounds.width > 0 && bounds.height > 0, 'Expected visible nonzero bounds');
  return bounds;
}

async function cameraPoint(page: Page, x: number, y: number): Promise<{x: number; y: number}> {
  return page.locator('#stage-camera').evaluate((element, point) => {
    const matrix = (element as SVGGraphicsElement).getScreenCTM();
    if (!matrix) throw new Error('Camera has no screen transform');
    const local = new DOMPoint(point.x, point.y).matrixTransform(matrix.inverse());
    return {x: local.x, y: local.y};
  }, {x, y});
}

async function resizePanel(page: Page, panelId: string, separatorId: string, pointerDelta: number): Promise<void> {
  const panel = page.locator('#' + panelId);
  const separator = page.locator('#' + separatorId);
  assert.equal(await separator.getAttribute('role'), 'separator');
  assert.equal(await separator.getAttribute('aria-orientation'), 'vertical');
  assert.ok(await separator.getAttribute('aria-label') || await separator.getAttribute('aria-labelledby'), 'Separator has an accessible name');
  const original = await box(panel);
  await separator.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(({id, width}) =>
    Math.abs(document.getElementById(id)!.getBoundingClientRect().width - width) > 1, {id: panelId, width: original.width});
  const keyboardWidth = (await box(panel)).width;
  const handle = await box(separator);
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + pointerDelta, handle.y + handle.height / 2, {steps: 4});
  await page.mouse.up();
  await page.waitForFunction(({id, width}) =>
    Math.abs(document.getElementById(id)!.getBoundingClientRect().width - width) > 1, {id: panelId, width: keyboardWidth});
  assert.ok((await box(panel)).width >= 160, 'Resized panels remain readable');
}

// Exercise the actual editor DOM and native file boundary, not a test adapter or app hooks.
test('workspace imports safely, selects artwork, navigates the tree, and controls its viewport', {timeout: 45000}, async () => {
  const server = await startEditorServer(0);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
    const page = await browser.newPage({viewport: {width: 1440, height: 960}, deviceScaleFactor: 1});
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    const remoteRequests: string[] = [];
    const origin = new URL(server.url).origin;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const url = new URL(request.url());
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== origin) remoteRequests.push(url.href);
    });
    // Record accidental source fetches without letting a compromised import contact the network.
    await page.route('https://editor-import.invalid/**', route => route.abort());
    await page.goto(new URL('/editor/', server.url).href);
    await page.getByRole('button', {name: 'Import SVG', exact: true}).waitFor();
    assert.equal(await page.locator('#import-svg').getAttribute('id'), 'import-svg');
    assert.equal(await page.locator('#svg-file').getAttribute('type'), 'file');
    assert.match(await page.locator('#svg-file').getAttribute('accept') ?? '', /\.svg|image\/svg\+xml/);
    assert.equal(await page.locator('#hierarchy').getAttribute('role'), 'tree');
    assert.equal(await page.locator('#status').getAttribute('role'), 'status');
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'true');

    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/import-primitives.svg', import.meta.url)));
    const tree = page.locator('#hierarchy');
    await tree.getByRole('treeitem', {name: 'Safe imported primitives and local compositing', exact: true}).waitFor();
    await expandHierarchy(page);
    const ellipse = tree.getByRole('treeitem', {name: 'ellipse', exact: true});
    await ellipse.waitFor();
    assert.equal(await tree.getByRole('treeitem', {name: 'duplicate', exact: true}).count(), 2);
    const ids = await tree.getByRole('treeitem').evaluateAll(rows => rows.map(row => row.getAttribute('data-node-id')));
    assert.ok(ids.every(id => id && /^node-\d+$/.test(id)), 'Original source IDs never become scene identifiers');
    assert.equal(new Set(ids).size, ids.length, 'Duplicate source IDs remain independently selectable');
    await selectAndInspect(page, ellipse, 'ellipse');
    const inspectorText = await page.locator('#inspector-panel').innerText();
    assert.match(inspectorText, /fill/i);
    assert.match(inspectorText, /stroke/i);
    assert.match(inspectorText, /transform/i);
    assert.equal(await page.locator('#inspector-panel .paint-swatch').first().evaluate(element => getComputedStyle(element).backgroundColor),
      'rgb(90, 180, 172)', 'Inspector swatch reflects the selected fill');
    assert.equal(await page.locator('#inspector-panel input:not([readonly]):not([disabled]), #inspector-panel textarea:not([readonly]):not([disabled]), #inspector-panel select:not([disabled]), #inspector-panel [contenteditable="true"]').count(), 0, 'Inspector properties are read-only');

    const ellipseId = await ellipse.getAttribute('data-node-id');
    const ellipsePath = page.locator(`#stage path[data-node-id="${ellipseId}"]`);
    const shapeBounds = await box(ellipsePath);
    const outlineBounds = await box(page.locator('#selection-outline'));
    const tolerance = Math.max(6, shapeBounds.width * 0.15);
    for (const key of ['x', 'y', 'width', 'height'] as const) {
      assert.ok(Math.abs(shapeBounds[key] - outlineBounds[key]) <= tolerance, `Selection outline tracks the selected ${key}`);
    }
    const polygon = tree.getByRole('treeitem', {name: 'polygon', exact: true});
    await polygon.click({modifiers: ['Control']});
    await selected(page, polygon, 'polygon');

    // Keyboard focus follows visible tree rows; left/right collapse and expand groups.
    const layer = tree.getByRole('treeitem', {name: 'paint-layer', exact: true});
    await layer.focus();
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('[role="treeitem"][aria-label="paint-layer"]')?.getAttribute('aria-expanded') === 'false');
    assert.equal(await ellipse.isVisible(), false);
    await page.keyboard.press('ArrowRight');
    await ellipse.waitFor();
    await page.waitForFunction(() => document.querySelector('[role="treeitem"][aria-label="paint-layer"]')?.getAttribute('aria-expanded') === 'true');
    await page.keyboard.press('ArrowRight');
    await focused(page, tree.getByRole('treeitem', {name: 'duplicate', exact: true}).first());
    await page.keyboard.press('Home');
    const first = tree.getByRole('treeitem').first();
    await focused(page, first);
    await page.keyboard.press('End');
    await focused(page, tree.getByRole('treeitem').last());
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await focused(page, layer);
    await page.keyboard.press('Enter');
    await selected(page, layer, 'paint-layer');

    // Stage picking must reopen collapsed ancestors, without a test-only selection API.
    await expandHierarchy(page);
    const overlap = tree.getByRole('treeitem', {name: 'overlap-left', exact: true});
    const overlapId = await overlap.getAttribute('data-node-id');
    assert.ok(overlapId);
    await tree.getByRole('button', {name: 'Collapse composite', exact: true}).click();
    assert.equal(await overlap.isVisible(), false);
    const overlapPath = page.locator(`#stage path[data-node-id="${overlapId}"]`);
    const overlapBounds = await box(overlapPath);
    await overlapPath.click({position: {x: overlapBounds.width * 0.15, y: overlapBounds.height * 0.2}});
    await selected(page, overlap, 'overlap-left');
    await overlap.waitFor();
    await tree.getByRole('button', {name: 'Collapse composite', exact: true}).waitFor();
    await box(page.locator('#selection-outline'));

    const artboard = tree.getByRole('treeitem').first();
    const artboardName = await artboard.getAttribute('aria-label');
    assert.ok(artboardName);
    await page.locator('#artboard-context').click();
    await selected(page, artboard, artboardName);
    assert.match(await page.locator('#inspector-panel').innerText(), /artboard/i);
    await box(page.locator('#selection-outline'));
    await selectAndInspect(page, overlap, 'overlap-left');

    await page.locator('#zoom-fit').click();
    const fittedCamera = await page.locator('#stage-camera').getAttribute('transform');
    const fittedZoom = Number.parseFloat(await page.locator('#zoom-value').innerText());
    assert.ok(fittedZoom > 0);
    const stage = await box(page.locator('#stage'));
    const anchor = {x: stage.x + stage.width * 0.61, y: stage.y + stage.height * 0.43};
    const beforeWheel = await cameraPoint(page, anchor.x, anchor.y);
    await page.mouse.move(anchor.x, anchor.y);
    await page.mouse.wheel(0, -180);
    await page.waitForFunction(previous => document.getElementById('stage-camera')?.getAttribute('transform') !== previous, fittedCamera);
    await page.waitForFunction(zoom => Number.parseFloat(document.getElementById('zoom-value')!.textContent!) > zoom, fittedZoom);
    const afterWheel = await cameraPoint(page, anchor.x, anchor.y);
    assert.ok(Math.abs(beforeWheel.x - afterWheel.x) < 1 && Math.abs(beforeWheel.y - afterWheel.y) < 1, 'Wheel zoom is anchored under the pointer');
    const wheelZoom = Number.parseFloat(await page.locator('#zoom-value').innerText());
    await page.locator('#zoom-in').click();
    await page.waitForFunction(zoom => Number.parseFloat(document.getElementById('zoom-value')!.textContent!) > zoom, wheelZoom);
    const zoomedIn = Number.parseFloat(await page.locator('#zoom-value').innerText());
    await page.locator('#zoom-out').click();
    await page.waitForFunction(zoom => Number.parseFloat(document.getElementById('zoom-value')!.textContent!) < zoom, zoomedIn);
    await page.locator('#zoom-fit').click();
    await page.waitForFunction(camera => document.getElementById('stage-camera')?.getAttribute('transform') === camera, fittedCamera);

    // The Hand tool really pans when dragging across a different painted path.
    await page.locator('#tool-pan').click();
    assert.equal(await page.locator('#tool-pan').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'false');
    const panStart = await box(ellipsePath);
    await page.mouse.move(panStart.x + panStart.width / 2, panStart.y + panStart.height / 2);
    await page.mouse.down();
    await page.mouse.move(panStart.x + panStart.width / 2 + 65, panStart.y + panStart.height / 2 + 35, {steps: 4});
    await page.mouse.up();
    await page.waitForFunction(previous => document.getElementById('stage-camera')?.getAttribute('transform') !== previous, fittedCamera);
    await selected(page, overlap, 'overlap-left');
    assert.equal(Number.parseFloat(await page.locator('#zoom-value').innerText()), fittedZoom, 'Panning does not zoom');
    await page.locator('#zoom-fit').click();
    await page.waitForFunction(camera => document.getElementById('stage-camera')?.getAttribute('transform') === camera, fittedCamera);
    await page.locator('#tool-select').click();
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'true');

    await resizePanel(page, 'layers-panel', 'layers-separator', 36);
    await resizePanel(page, 'inspector-panel', 'inspector-separator', -36);
    const resizedStage = await box(page.locator('#stage'));
    assert.ok(resizedStage.width >= 400 && resizedStage.height >= 300, 'Panel resizing preserves a useful viewport');
    assert.ok(resizedStage.x >= (await box(page.locator('#layers-panel'))).x + (await box(page.locator('#layers-panel'))).width);
    assert.ok(resizedStage.x + resizedStage.width <= (await box(page.locator('#inspector-panel'))).x + 1);
    await page.locator('#zoom-fit').click();

    const retainedCamera = await page.locator('#stage-camera').getAttribute('transform');
    const retainedArtwork = await page.locator('#stage-camera').innerHTML();
    await page.locator('#svg-file').setInputFiles({
      name: 'hostile.svg', mimeType: 'image/svg+xml',
      buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" onload="globalThis.__editorSentinel = 1">
        <script>globalThis.__editorSentinel = 2</script>
        <image id="import-sentinel" href="https://editor-import.invalid/art.png" width="100" height="100"/>
        <foreignObject id="malicious-marker" width="100" height="100"><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://editor-import.invalid/frame"/></foreignObject>
      </svg>`),
    });
    await page.locator('#import-report[open]').waitFor();
    assert.equal(await page.locator('#import-report').evaluate(element => element.tagName), 'DIALOG');
    const report = await page.locator('#report-list').innerText();
    assert.match(report, /script|event|onload/i);
    assert.match(report, /remove|replace|convert/i, 'Blocked reports provide an actionable source correction');
    assert.ok(report.length > 80, 'Import issues are readable, not just status codes');
    assert.equal(await page.locator('#stage-camera').innerHTML(), retainedArtwork, 'A blocked source cannot replace existing artwork');
    assert.equal(await page.locator('#stage-camera').getAttribute('transform'), retainedCamera, 'A blocked source cannot reset the camera');
    await selected(page, overlap, 'overlap-left');
    assert.equal(await page.locator('#import-sentinel, #malicious-marker, #stage script, #stage image, #stage foreignObject, #stage iframe, [onload*="__editorSentinel"]').count(), 0, 'Original source markup is never mounted');
    assert.equal(await page.evaluate(() => Reflect.get(globalThis, '__editorSentinel')), undefined, 'Source scripts never execute');
    assert.deepEqual(remoteRequests, [], 'Importing artwork never fetches external resources');
    await page.locator('#close-report').click();
    await page.locator('#import-report').waitFor({state: 'hidden'});

    // A report does not poison later imports; success replaces the single scene.
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/nested-hole.svg', import.meta.url)));
    await tree.getByRole('treeitem', {name: 'Filled contour with a hole under nested transforms', exact: true}).waitFor();
    await expandHierarchy(page);
    assert.equal(await tree.getByRole('treeitem', {name: 'ellipse', exact: true}).count(), 0);
    assert.equal(await page.locator('#stage path[data-node-id]').count(), 1);
    await selectAndInspect(page, tree.getByRole('treeitem', {name: 'path', exact: true}), 'path');
    await box(page.locator('#selection-outline'));
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/stroked-arm.svg', import.meta.url)));
    await tree.getByRole('treeitem', {name: 'Rest arm with two connected bones', exact: true}).waitFor();
    await expandHierarchy(page);
    await selectAndInspect(page,tree.getByRole('treeitem',{name:'upper-arm',exact:true}),'upper-arm');
    await box(page.locator('#selection-outline')); // A horizontal stroked path still needs a visible selection outline.
    assert.equal(await page.locator('#import-report').isVisible(), false);
    for (const role of ['button', 'link'] as const) {
      assert.equal(await page.getByRole(role, {name: /^(?:Export|Timeline|Play|Pause|Add keyframe)\b/i}).count(), 0, 'Later roadmap controls are not exposed as working features');
    }
    assert.deepEqual(errors, [], 'The real UI has no uncaught browser errors');
    assert.deepEqual(remoteRequests, []);
  } finally {
    try {
      await browser?.close();
    } finally {
      await server.close();
    }
  }
});
