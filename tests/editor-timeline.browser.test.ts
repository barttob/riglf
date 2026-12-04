import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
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
    assert.ok(original[0]?.includes('L'), 'Real weighted geometry exists before animation');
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
    await page.locator('#mode-setup').click();
    near(await tip(page, child), { x: 220, y: 110 });
    assert.deepEqual(await geometry(page), original, 'Animate did not rewrite rest geometry');
    await page.locator('#mode-pose').click();
    near(await tip(page, child), { x: 220, y: 110 });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
