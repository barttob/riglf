import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Locator, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

async function field(page: Page, id: string, value: string): Promise<void> {
  await page.locator('#' + id).fill(value);
  await page.locator('#' + id).press('Tab');
}
async function draw(page: Page, x1: number, x2: number): Promise<void> {
  const points = await page.locator('#stage-camera').evaluate((element, p) => {
    const m = (element as SVGGraphicsElement).getScreenCTM()!;
    return p.map(x => { const v = new DOMPoint(x, 110).matrixTransform(m); return { x: v.x, y: v.y }; });
  }, [x1, x2]);
  await page.mouse.move(points[0]!.x, points[0]!.y); await page.mouse.down();
  await page.mouse.move(points[1]!.x, points[1]!.y, { steps: 4 }); await page.mouse.up();
}
async function geometry(page: Page): Promise<string[]> {
  return page.locator('#stage [data-weighted] path').evaluateAll(elements => elements.map(e => e.getAttribute('d')!));
}
async function tip(page: Page, id: string): Promise<{ x: number; y: number }> {
  return page.locator(`#skeleton-overlay [data-bone-id="${id}"][data-bone-part="tip"]`).evaluate(element => ({
    x: Number(element.getAttribute('cx')), y: Number(element.getAttribute('cy')),
  }));
}
function near(a: { x: number; y: number }, b: { x: number; y: number }): void {
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 0.05, JSON.stringify({ a, b }));
}

test('timeline authors and edits a weighted elbow clip with shared undo and deterministic playback', { timeout: 30000 }, async () => {
  const server = await startEditorServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T00:00:00Z'));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/weighted-arm.svg', import.meta.url)));
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    await page.locator('#new-root-bone').click();
    await draw(page, 60, 140); await draw(page, 140, 220);
    const ids = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(e => e.getAttribute('data-bone-id')!));
    assert.equal(ids.length, 2);
    const child = ids[1]!;
    await page.locator('#tool-select').click();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#bind-weighted').click();
    const original = await geometry(page);
    assert.ok(original[0]?.includes('C'), 'Real weighted geometry exists before animation');
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#mode-animate').click();
    assert.equal(await page.locator('#mode-pose').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#reset-pose').isDisabled(), true);
    await field(page, 'timeline-clip-name', 'Elbow');
    await page.locator('#timeline-create').click();
    await field(page, 'timeline-fps', '30');
    await page.locator('#timeline-property').selectOption('rotation');
    await field(page, 'timeline-frame', '0');
    await field(page, 'timeline-key-value', '0');
    await page.locator('#timeline-insert-key').click();
    await field(page, 'timeline-frame', '60');
    await field(page, 'timeline-key-value', '60');
    await page.locator('#timeline-insert-key').click();
    // Focus is still on Insert key inside the timeline: global undo/redo shortcuts must still work.
    const keyAtEnd = page.locator('#timeline-tracks button[data-key-time="2"]');
    await page.keyboard.press('Control+z');
    assert.equal(await keyAtEnd.count(), 0, 'Ctrl+Z inside the timeline undoes the key insertion');
    await page.keyboard.press('Control+y');
    assert.equal(await keyAtEnd.count(), 1, 'Ctrl+Y inside the timeline redoes it');
    const bent = await geometry(page);
    assert.notDeepEqual(bent, original);
    const endTip = await tip(page, child);
    near(endTip, { x: 180, y: 110 + 80 * Math.sin(Math.PI / 3) });
    await field(page, 'timeline-frame', '30');
    const middle = await tip(page, child);
    near(middle, { x: 140 + 80 * Math.cos(Math.PI / 6), y: 150 });

    const endKey = page.locator('#timeline-tracks button[data-track-index="0"][data-key-time="2"]');
    await page.locator('#timeline-tracks button[data-track-index="0"][data-key-time="0"]').click();
    // Easing-only edits on several keys must not copy the first key's value onto the others.
    await endKey.click({ modifiers: ['Control'] });
    await page.locator('#timeline-easing').selectOption('stepped');
    await page.locator('#timeline-apply-keys').click();
    near(await tip(page, child), { x: 220, y: 110 });
    await field(page, 'timeline-frame', '60');
    near(await tip(page, child), endTip);
    await field(page, 'timeline-frame', '30');
    await page.locator('#undo').click();
    near(await tip(page, child), middle);
    await endKey.click();
    await field(page, 'timeline-key-frame', '45');
    await page.locator('#timeline-move-keys').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 1);
    await page.locator('#undo').click();
    assert.equal(await endKey.count(), 1);
    await endKey.click();
    await field(page, 'timeline-key-frame', '45');
    await page.locator('#timeline-duplicate-keys').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 1);
    await page.locator('#timeline-delete-keys').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 0);
    await page.locator('#undo').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 1);
    await page.locator('#redo').click();

    await page.locator('#timeline-panel').focus();
    await page.keyboard.press(' ');
    assert.equal(await page.locator('#timeline-play').textContent(), 'Pause', 'Space on the focused timeline starts playback');
    await page.keyboard.press(' ');
    assert.equal(await page.locator('#timeline-play').textContent(), 'Play');
    // Playback reaches the exact terminal pose; paused scrubbing reaches the same result.
    await page.locator('#timeline-loop').uncheck();
    await field(page, 'timeline-frame', '0');
    await page.locator('#timeline-play').click();
    await page.clock.runFor(2100);
    near(await tip(page, child), endTip);
    assert.deepEqual(await geometry(page), bent);
    assert.equal(await page.locator('#timeline-play').textContent(), 'Play');
    const historyAfterPlayback = await page.locator('#history-status').textContent();
    await field(page, 'timeline-fps', '60');
    await field(page, 'timeline-frame', '120');
    assert.deepEqual(await geometry(page), bent);
    assert.equal(await page.locator('#history-status').textContent(), historyAfterPlayback);
    await field(page, 'timeline-speed', '2');
    await page.locator('#timeline-loop').check();
    await field(page, 'timeline-frame', '0');
    await page.locator('#timeline-play').click(); await page.clock.runFor(500);
    await page.locator('#timeline-play').click();
    const playedTime = Number(await page.locator('#timeline-seconds').inputValue());
    assert.ok(playedTime > 0.95 && playedTime <= 1.01, 'Speed 2 advances approximately one second in 500 ms');
    const playedTip = await tip(page, child);
    near(playedTip, { x: 140 + 80 * Math.cos(playedTime * Math.PI / 6), y: 110 + 80 * Math.sin(playedTime * Math.PI / 6) });
    await field(page, 'timeline-frame', String(playedTime * 60));
    near(await tip(page, child), playedTip);
    assert.equal(await page.locator('#history-status').textContent(), historyAfterPlayback);

    await field(page, 'timeline-frame', '120');
    await mkdir('.proof', { recursive: true });
    await page.screenshot({ path: '.proof/timeline-elbow.png' });
    // Animate bone posing uses the same real stage endpoint affordance, but authors clip keys.
    await page.locator('#timeline-auto-key').check();
    const pointer = await page.locator('#stage-camera').evaluate((element, p) => {
      const m = (element as SVGGraphicsElement).getScreenCTM()!;
      return [p, { x: p.x + 15, y: p.y - 10 }].map(point => {
        const result = new DOMPoint(point.x, point.y).matrixTransform(m); return { x: result.x, y: result.y };
      });
    }, endTip);
    await page.mouse.move(pointer[0]!.x, pointer[0]!.y); await page.mouse.down();
    await page.mouse.move(pointer[1]!.x, pointer[1]!.y, { steps: 4 }); await page.mouse.up();
    near(await tip(page, child), { x: endTip.x + 15, y: endTip.y - 10 });
    await page.locator('#undo').click();
    near(await tip(page, child), endTip);
    assert.deepEqual(await geometry(page), bent, 'One undo restores all bone clip channels');
    await page.locator('#mode-setup').click();
    near(await tip(page, child), { x: 220, y: 110 });
    assert.deepEqual(await geometry(page), original, 'Animate did not rewrite rest geometry');
    await page.locator('#mode-pose').click();
    near(await tip(page, child), { x: 220, y: 110 });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('visual timeline gestures and stage keying use real pointer actions, one undo and cancellable previews', { timeout: 30000 }, async () => {
  const server = await startEditorServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({ name: 'stage.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="220"><rect id="moving" x="50" y="50" width="60" height="40" fill="#f80"/></svg>') });
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    const stagePoint = async (x: number, y: number) => page.locator('#stage-camera').evaluate((element, p) => {
      const point = new DOMPoint(p.x, p.y).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
      return { x: point.x, y: point.y };
    }, { x, y });
    const stageDrag = async (x: number, y: number, dx: number, dy: number, cancel = false) => {
      const from = await stagePoint(x, y), to = await stagePoint(x + dx, y + dy);
      await page.mouse.move(from.x, from.y); await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 4 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    const dragKey = async (locator: Locator, dx: number, cancel = false, duplicate = false) => {
      const box = (await locator.boundingBox())!;
      if (duplicate) await page.keyboard.down('Alt');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2, { steps: 4 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
      if (duplicate) await page.keyboard.up('Alt');
    };
    await page.locator('#mode-animate').click();
    await field(page, 'timeline-clip-name', 'Direct');
    await page.locator('#timeline-create').click();
    assert.equal(await page.locator('#timeline-auto-key').isChecked(), true, 'Auto-key starts on');
    await page.locator('#timeline-auto-key').uncheck();
    await stageDrag(80, 70, 30, 10);
    assert.equal(await page.locator('.timeline-key').count(), 0, 'Manual stage preview does not author keys');
    assert.match(await page.locator('#timeline-stage-state').textContent() ?? '', /Unkeyed/);
    const saved = page.waitForEvent('download');
    await page.locator('#save-project').click();
    const download = await saved;
    const project = JSON.parse(await readFile((await download.path())!, 'utf8'));
    assert.deepEqual(project.artboards.find((board: {id:string}) => board.id === project.activeArtboardId).document.clips[0].tracks, [], 'Saving an unkeyed preview captures only authored clip state');
    await page.locator('#timeline-set-key').click();
    assert.equal(await page.locator('.timeline-key').count(), 2, 'A translate drag keys only X and Y');
    await page.locator('#undo').click();
    assert.equal(await page.locator('.timeline-key').count(), 0, 'A complete transform is one history entry');
    await page.locator('#redo').click();
    await page.locator('#timeline-auto-key').check();
    await field(page, 'timeline-frame', '24');
    await stageDrag(110, 80, 20, 0);
    assert.equal(await page.locator('.timeline-key[data-key-time="1"]').count(), 1, 'A horizontal drag keys only X');
    const history = await page.locator('#history-status').textContent();
    await stageDrag(130, 80, 10, 0, true);
    assert.equal(await page.locator('#history-status').textContent(), history, 'Cancelled stage gestures preserve history');
    await page.locator('#undo').click();
    assert.equal(await page.locator('.timeline-key[data-key-time="1"]').count(), 0, 'Auto-key is one undo for all channels');
    await page.locator('#redo').click();

    const x0 = page.locator('.timeline-key[data-track-index="0"][data-key-time="0"]');
    const y0 = page.locator('.timeline-key[data-track-index="1"][data-key-time="0"]');
    await x0.click(); await y0.click({ modifiers: ['Shift'] });
    assert.equal(await page.locator('.timeline-key[aria-pressed="true"]').count(), 2);
    await dragKey(x0, 60);
    assert.equal(await page.locator('.timeline-key[data-key-time="0.5"]').count(), 2, 'Spatial multi-key drag snaps to frame time');
    await page.locator('#undo').click();
    await x0.click();
    await dragKey(x0, 60, true);
    assert.equal(await x0.count(), 1, 'Escape restores the exact source key times');
    await dragKey(x0, 60, false, true);
    assert.equal(await page.locator('.timeline-key[data-track-index="0"][data-key-time="0.5"]').count(), 1, 'Alt-drag duplicates');
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('.timeline-key[data-track-index="0"][data-key-time="0.5"]').count(), 0);

    await x0.click();
    const handle = (await page.locator('#timeline-curve [data-curve-handle="0"]').boundingBox())!;
    const beforeCurve = await page.locator('#history-status').textContent();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 20, handle.y + handle.height / 2 - 20, { steps: 3 });
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.equal(await page.locator('#timeline-easing').inputValue(), 'linear');
    assert.equal(await page.locator('#history-status').textContent(), beforeCurve, 'Cancelling curve edits preserves history');
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 20, handle.y + handle.height / 2 - 20, { steps: 3 }); await page.mouse.up();
    assert.equal(await page.locator('#timeline-easing').inputValue(), 'cubic');
    await page.locator('#undo').click();
    await x0.click();
    assert.equal(await page.locator('#timeline-easing').inputValue(), 'linear');
    await field(page, 'timeline-zoom', '240');
    const ruler = (await page.locator('.timeline-ruler-ticks').boundingBox())!;
    await page.mouse.click(ruler.x + 123, ruler.y + ruler.height / 2);
    assert.equal(Number(await page.locator('#timeline-frame').inputValue()), 12, 'Ruler scrub snaps to nearest frame');
    await page.locator('#timeline-snap').uncheck();
    await page.mouse.click(ruler.x + 123, ruler.y + ruler.height / 2);
    assert.ok(Math.abs(Number(await page.locator('#timeline-seconds').inputValue()) - 0.5125) < 1e-6);
    await page.locator('#timeline-snap').check();
    await page.mouse.click(ruler.x + 120, ruler.y + ruler.height / 2);
    for (const mode of ['rotate', 'scale']) {
      const handle = (await page.locator(`[data-transform-handle="${mode}"]`).first().boundingBox())!;
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2 + (mode === 'rotate' ? 30 : -20), handle.y + handle.height / 2 - 20, { steps: 4 }); await page.mouse.up();
      // Pivot rotation changes X/Y/rotation; corner scaling changes X/Y/scaleX/scaleY. Untouched channels get no keys.
      assert.equal(await page.locator('.timeline-key[data-key-time="0.5"]').count(), mode === 'rotate' ? 3 : 4, `${mode} keys only changed channels`);
      await page.locator('#undo').click();
      assert.equal(await page.locator('.timeline-key[data-key-time="0.5"]').count(), 0, `${mode} is one undo`);
    }
    await page.locator('#mode-setup').click();
    const originalCenter = await stagePoint(80, 70);
    await page.mouse.click(originalCenter.x, originalCenter.y);
    const bounds = await page.locator('#selection-outline').evaluate(element => ({ x: Number(element.getAttribute('x')) + Number(element.getAttribute('width')) / 2, y: Number(element.getAttribute('y')) + Number(element.getAttribute('height')) / 2 }));
    near(bounds, { x: 80, y: 70 });
    assert.deepEqual(errors, []);
    await mkdir('.proof', { recursive: true });
    await page.locator('#mode-animate').click();
    await page.screenshot({ path: '.proof/timeline-visual-stage.png' });
  } finally { await browser.close(); await server.close(); }
});

test('keyframe editor: named object groups, summary drag, box select, wheel zoom and graph key/handle editing', { timeout: 30000 }, async () => {
  const server = await startEditorServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({ name: 'stage.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="220"><rect id="moving" aria-label="Box" x="50" y="50" width="60" height="40" fill="#f80"/></svg>') });
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    const stagePoint = async (x: number, y: number) => page.locator('#stage-camera').evaluate((element, p) => {
      const point = new DOMPoint(p.x, p.y).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
      return { x: point.x, y: point.y };
    }, { x, y });
    const stageDrag = async (x: number, y: number, dx: number, dy: number) => {
      const from = await stagePoint(x, y), to = await stagePoint(x + dx, y + dy);
      await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move(to.x, to.y, { steps: 4 }); await page.mouse.up();
    };
    await page.locator('#mode-animate').click();
    // No clip yet: the first canvas drag creates one and auto-keys only the changed channels.
    await stageDrag(80, 70, 30, 10);
    assert.equal(await page.locator('#timeline-clip option').count(), 1, 'First drag creates a clip');
    await field(page, 'timeline-frame', '24');
    await stageDrag(110, 80, 20, 20);
    assert.equal(await page.locator('.timeline-group-name').innerText(), 'Box', 'Object rows show names, not IDs');
    assert.deepEqual(await page.locator('.timeline-channel-name').allInnerTexts(), ['X', 'Y']);
    assert.match(await page.locator('#timeline-target').innerText(), /Artwork · Box/);
    // Collapse hides channel rows; the object row keeps one summary diamond per keyed time.
    await page.locator('[data-group-toggle]').click();
    assert.equal(await page.locator('.timeline-channel').count(), 0);
    assert.equal(await page.locator('.timeline-summary').count(), 2);
    const summary = page.locator('.timeline-summary[data-summary-time="1"]'), box = (await summary.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 }); await page.mouse.up();
    assert.equal(await page.locator('.timeline-summary[data-summary-time="1.5"]').count(), 1, 'Summary drag moves every channel at that time');
    await page.locator('[data-group-toggle]').click();
    assert.equal(await page.locator('.timeline-key[data-key-time="1.5"]').count(), 2);
    // Box-select the two keys at 1.5 s.
    const lanes = (await page.locator('.timeline-channel .timeline-track-keys').first().boundingBox())!;
    const late = (await page.locator('.timeline-key[data-key-time="1.5"]').first().boundingBox())!;
    await page.mouse.move(late.x - 10, lanes.y + 2); await page.mouse.down();
    await page.mouse.move(late.x + late.width + 10, lanes.y + lanes.height * 2 - 2, { steps: 4 }); await page.mouse.up();
    assert.equal(await page.locator('.timeline-key[aria-pressed="true"]').count(), 2);
    assert.match(await page.locator('#timeline-selected-count').innerText(), /2 keys selected/);
    // Ctrl + wheel zooms time.
    const before = Number(await page.locator('#timeline-zoom').inputValue());
    await page.mouse.move(late.x, late.y); await page.keyboard.down('Control'); await page.mouse.wheel(0, -300); await page.keyboard.up('Control');
    assert.ok(Number(await page.locator('#timeline-zoom').inputValue()) > before);
    // Graph editor: drag the selected X key down raises its value; apply cubic easing and drag a handle.
    await page.locator('.timeline-key[data-track-index="0"][data-key-time="0"]').click();
    await page.locator('#timeline-easing').selectOption('cubic'); await page.locator('#timeline-apply-keys').click();
    await page.locator('#timeline-graph-toggle').click();
    assert.equal(await page.locator('.timeline-graph-curve').count(), 1);
    const handle = page.locator('[data-graph-handle="1"]'), hb = (await handle.boundingBox())!;
    const easingBefore = await page.locator('#timeline-cubic-x1').inputValue();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2); await page.mouse.down();
    await page.mouse.move(hb.x + hb.width / 2 + 40, hb.y + hb.height / 2, { steps: 4 }); await page.mouse.up();
    assert.notEqual(await page.locator('#timeline-cubic-x1').inputValue(), easingBefore, 'Dragging a curve handle edits the cubic easing');
    assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Edit animation easing');
    const point = page.locator('[data-graph-key]').last();
    await point.click();
    const pb = (await point.boundingBox())!, valueBefore = Number(await page.locator('#timeline-key-value').inputValue());
    await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2); await page.mouse.down();
    await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2 - 30, { steps: 4 }); await page.mouse.up();
    assert.ok(Number(await page.locator('#timeline-key-value').inputValue()) > valueBefore, 'Dragging a graph key up raises its value');
    assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Edit animation key');
    await page.locator('#undo').click();
    assert.equal(Number(await page.locator('#timeline-key-value').inputValue()), valueBefore);
    // The object name selects its artwork.
    await page.locator('#timeline-graph-toggle').click();
    await page.locator('.timeline-group-name').click();
    assert.equal(await page.locator('#hierarchy [aria-selected="true"]').count(), 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
