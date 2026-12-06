import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import type { ProjectFile } from '../src/project/types.ts';

const simple = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="100"><rect aria-label="Original artwork" x="10" y="10" width="80" height="60" fill="#467fcf"/></svg>';
async function importSimple(page: Page): Promise<void> {
  await page.locator('#svg-file').setInputFiles({ name: 'local.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(simple) });
  await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
}
async function saved(page: Page): Promise<void> {
  await page.locator('#autosave-status[data-state="saved"]').waitFor();
}
async function field(page: Page, id: string, value: string): Promise<void> {
  await page.locator('#' + id).fill(value); await page.locator('#' + id).press('Tab');
}
async function draw(page: Page, from: number, to: number): Promise<void> {
  const points = await page.locator('#stage-camera').evaluate((element, values) => {
    const matrix = (element as SVGGraphicsElement).getScreenCTM()!;
    return values.map(x => { const p = new DOMPoint(x, 110).matrixTransform(matrix); return { x: p.x, y: p.y }; });
  }, [from, to]);
  await page.mouse.move(points[0]!.x, points[0]!.y); await page.mouse.down();
  await page.mouse.move(points[1]!.x, points[1]!.y, { steps: 4 }); await page.mouse.up();
}
async function geometry(page: Page): Promise<string[]> {
  return page.locator('#stage [data-weighted] path').evaluateAll(elements => elements.map(element => element.getAttribute('d')!));
}
async function downloadText(page: Page): Promise<string> {
  const pending = page.waitForEvent('download'); await page.locator('#save-project').click();
  const download = await pending, stream = await download.createReadStream();
  assert.ok(stream); const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

test('reload recovers completed rig, binding and clip edits, not an interrupted pose preview', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/weighted-arm.svg', import.meta.url)));
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    await page.locator('#new-root-bone').click(); await draw(page, 60, 140); await draw(page, 140, 220);
    const ids = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!));
    const child = ids[1]!;
    await page.locator('#tool-select').click();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#bind-weighted').click();
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#mode-animate').click();
    await field(page, 'timeline-clip-name', 'Bend'); await page.locator('#timeline-create').click();
    await field(page, 'timeline-fps', '30'); await page.locator('#timeline-property').selectOption('rotation');
    await field(page, 'timeline-key-value', '0'); await page.locator('#timeline-insert-key').click();
    await field(page, 'timeline-frame', '60'); await field(page, 'timeline-key-value', '60');
    await page.locator('#timeline-insert-key').click(); await field(page, 'timeline-frame', '30');
    await field(page, 'timeline-clip-name', 'Recovery bend'); await page.locator('#timeline-rename').click();
    const animated = await geometry(page); assert.ok(animated.length);
    await saved(page);
    // Recover into Pose, where geometry depends on the retained Pose; Animate would ignore it.
    await page.locator('#mode-pose').click();
    await page.locator('#bone-rotation').fill('15'); await page.locator('#bone-rotation').press('Enter');
    await saved(page);
    const committedPose = await geometry(page);
    assert.notDeepEqual(committedPose, animated);
    await page.locator('#bone-rotation').fill('75');
    assert.notDeepEqual(await geometry(page), committedPose, 'The uncommitted preview visibly changes geometry');
    await page.reload();
    await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    assert.equal(await page.locator('#mode-pose').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await geometry(page), committedPose, 'The committed 15° Pose is recovered; the interrupted 75° preview is not');
    await page.locator('#mode-animate').click();
    assert.deepEqual(await geometry(page), animated, 'The clip and playhead are recovered too');
    assert.equal(await page.locator('#timeline-frame').inputValue(), '30');
    assert.equal(await page.locator('#timeline-clip-name').inputValue(), 'Recovery bend');
    assert.equal(await page.locator('#undo').isDisabled(), true);
    assert.equal(await page.locator('#timeline-play').textContent(), 'Play');
    assert.deepEqual(await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!)), ids);
    await field(page, 'timeline-clip-name', 'Temporary rename'); await page.locator('#timeline-rename').click();
    await page.locator('#undo').click(); await saved(page);
    await page.reload(); await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    assert.equal(await page.locator('#timeline-clip-name').inputValue(), 'Recovery bend', 'Undo is itself a completed checkpoint');
    await mkdir('.proof', { recursive: true }); await page.screenshot({ path: '.proof/autosave-recovered.png' });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('aborted IndexedDB write retains the last completed autosave and explicit download still works', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url); await importSimple(page); await saved(page);
    // Fault injection aborts the real browser transaction; it does not fake UI state or a saved result.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(this: IDBObjectStore, value: unknown, key?: IDBValidKey): IDBRequest<IDBValidKey> {
        const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
        this.transaction.abort(); return request;
      };
    });
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#rename-node').fill('Unsaved version'); await page.locator('#rename-node').press('Enter');
    await page.locator('#autosave-status[data-state="error"]').waitFor();
    assert.match(await page.locator('#autosave-error').textContent() ?? '', /failed.*Save project/i);

    await page.locator('#projects-button').click();
    // The in-app confirmation replaces the browser confirm; Cancel keeps the current project.
    page.on('dialog',dialog => assert.fail('unexpected browser dialog: '+dialog.message()));
    await page.locator('#projects-new').click();
    await page.locator('#confirm-dialog[open]').waitFor();
    assert.equal(await page.locator('#confirm-title').textContent(),'Autosave failed');
    assert.match(await page.locator('#confirm-message').textContent() ?? '',/discard the unsaved changes/);
    await page.locator('#confirm-cancel').click();
    await page.locator('#status').filter({ hasText: 'Current project kept open' }).waitFor();
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Unsaved version', exact: true }).count(), 1);
    assert.equal(await page.locator('#save-project').isEnabled(), true);
    const downloaded = JSON.parse(await downloadText(page)) as ProjectFile;
    const board = downloaded.artboards.find(board => board.id === downloaded.activeArtboardId);
    assert.ok(board);
    assert.equal(board.document.scene.root.children[0]!.name, 'Unsaved version');
    await mkdir('.proof', { recursive: true }); await page.screenshot({ path: '.proof/autosave-failed.png' });
    await page.reload(); await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).count(), 1);
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Unsaved version', exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('Projects window deletes another local project, keeps the open one, and the deletion survives reload', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url); await importSimple(page); await saved(page);
    await page.locator('#projects-button').click(); await page.locator('#projects-new').click();
    // New project starts with an empty artboard, so the import places artwork into it.
    await page.locator('#svg-file').setInputFiles({ name: 'second.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(simple) });
    await page.locator('#status').filter({ hasText: 'Placed second.svg' }).waitFor(); await saved(page);
    const rows = page.locator('#projects-recent .recent-row');
    const openRows = async () => { await page.locator('#projects-button').click(); await rows.first().waitFor(); };
    await openRows();
    assert.equal(await rows.count(), 2);
    const current = rows.filter({ has: page.locator('[aria-current="true"]') }), other = rows.filter({ hasNot: page.locator('[aria-current="true"]') });
    assert.equal(await current.locator('.recent-delete').isDisabled(), true, 'the open project cannot be deleted');
    // Cancelling the in-app confirmation (Escape or Cancel) keeps the project; no browser dialog is used.
    page.on('dialog', dialog => assert.fail('unexpected browser dialog: ' + dialog.message()));
    await other.locator('.recent-delete').click();
    await page.locator('#confirm-dialog[open]').waitFor();
    assert.match(await page.locator('#confirm-message').textContent() ?? '', /cannot be undone/);
    await page.keyboard.press('Escape');
    await page.locator('#confirm-dialog:not([open])').waitFor({ state: 'attached' });
    assert.equal(await rows.count(), 2);
    assert.equal(await page.locator('#projects-dialog').getAttribute('open'), '', 'the Projects window stays open');
    await other.locator('.recent-delete').click();
    await page.locator('#confirm-cancel').click();
    assert.equal(await rows.count(), 2);
    await other.locator('.recent-delete').click();
    await page.locator('#confirm-accept').click();
    await page.locator('#status').filter({ hasText: 'Deleted local project' }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#projects-recent .recent-row').length === 1);
    assert.equal(await current.count(), 1);
    await page.keyboard.press('Escape');
    // The open project still recovers and the deleted one stays gone after reload.
    await page.reload(); await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    await openRows();
    assert.equal(await rows.count(), 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('denied IndexedDB access shows a clear error without disabling editing or project download', { timeout: 15000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('Storage access denied', 'SecurityError'); } }));
    await page.goto(server.url);
    await page.locator('#autosave-status[data-state="error"]').waitFor();
    assert.match(await page.locator('#autosave-error').textContent() ?? '', /denied|unavailable/i);
    await importSimple(page); await page.locator('#autosave-status[data-state="error"]').waitFor();
    const project = JSON.parse(await downloadText(page)) as ProjectFile;
    const board = project.artboards.find(board => board.id === project.activeArtboardId);
    assert.ok(board);
    assert.equal(board.source.originalSource, simple);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('projects window starts a new project and reopens a recent one, also after reload', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#projects-button').click();
    await page.locator('#projects-recent').getByText('No recent projects yet').waitFor();
    await page.locator('#close-projects').click();
    await importSimple(page); await saved(page);
    const recent = page.locator('#projects-recent .recent-project');
    await page.locator('#projects-button').click();
    await recent.filter({ hasText: 'local' }).filter({ hasText: 'Open now' }).waitFor();
    await page.locator('#projects-new').click();
    await page.locator('#status').filter({ hasText: 'New project' }).waitFor();
    assert.equal(await page.locator('#projects-dialog').evaluate(dialog => (dialog as HTMLDialogElement).open), false);
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).count(), 0, 'New project starts empty');
    assert.equal(await page.locator('#undo').isDisabled(), true, 'New project starts with fresh history');
    await field(page, 'artboard-name', 'Second board'); await saved(page);
    await page.reload();
    await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    await page.locator('#projects-button').click();
    await recent.nth(1).waitFor();
    assert.equal(await recent.count(), 2, 'Both projects stay listed after reload');
    await recent.filter({ hasText: 'Open now' }).waitFor();
    await recent.filter({ hasText: 'local' }).click();
    await page.locator('#status').filter({ hasText: 'Opened recent project · local' }).waitFor();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).waitFor();
    await saved(page);
    await page.locator('#projects-button').click();
    await recent.nth(1).waitFor();
    assert.match(await recent.first().innerText(), /local[\s\S]*Open now/, 'The reopened project moves to the top and is marked open');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
