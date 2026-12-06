import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { buildCharacterProject, CHARACTER_PROJECT_PATH } from '../scripts/example-characters.ts';
import { decodeProject } from '../src/project/codec.ts';
import { compileRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';

test('example character project is current, fully rigged and animated, and opens from the Projects window', { timeout: 120000 }, async () => {
  const committed = await readFile(CHARACTER_PROJECT_PATH, 'utf8');
  assert.equal(await buildCharacterProject(), committed, `${CHARACTER_PROJECT_PATH} is stale: run npm run demo:characters`);
  const project = decodeProject(committed);
  assert.equal(project.artboards.length, 12);
  const durations = new Set<number>();
  for (const board of project.artboards) {
    const doc = board.document, [idle, action] = doc.clips;
    assert.ok(doc.rig.bones.length >= 3 && doc.bindings.length >= 1, `${board.name} is rigged`);
    const animated = (clip: typeof idle) => new Set(clip?.tracks.filter(track => track.target === 'bone').map(track => track.id));
    assert.ok(idle?.name === 'Idle' && animated(idle).size === doc.rig.bones.length, `${board.name}: Idle animates every bone`);
    assert.ok(action?.name === 'Action' && animated(action).size === doc.rig.bones.length && action.events?.length === 3, `${board.name}: Action with events`);
    durations.add(idle.duration);
    assert.equal(board.editor.mode, 'animate');
  }
  assert.equal(durations.size, 12, 'Idle loop lengths differ per character');
  // Every weighted part stays fold-free through both clips, as the player and baker evaluate them.
  const asset = compileRuntimeAsset(project);
  for (const artboard of asset.artboards) for (const clip of artboard.clips) for (let k = 0; k <= 64; k++) {
    const frame = evaluateRuntimeClip(asset, artboard.id, clip.id, clip.duration * k / 64, true);
    for (const [id, part] of frame.weighted) assert.deepEqual(part.warnings, [], `${artboard.name} ${clip.name} ${id}`);
  }

  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    // The empty canvas offers the example directly.
    await page.locator('#empty-stage').screenshot({ path: '.proof/empty-stage.png' });
    await page.locator('#empty-example').click();
    await page.locator('#status').filter({ hasText: 'Opened example' }).waitFor();
    assert.equal(await page.locator('#empty-stage').isHidden(), true);
    assert.equal(await page.locator('#artboard-list option').count(), project.artboards.length);
    // And so does the Projects window.
    await page.locator('#projects-button').click();
    await page.locator('#projects-example').click();
    await page.locator('#status').filter({ hasText: 'Opened example' }).waitFor();
    assert.deepEqual(await page.locator('#artboard-list option').allTextContents(), project.artboards.map(board => board.name));
    // Pick a later board and play: rigidly bound artwork moves on the stage.
    await page.locator('#artboard-list').selectOption({ label: project.artboards[6]!.name });
    const transforms = () => page.locator('#stage [data-node-id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('transform')).join('|'));
    const before = await transforms();
    await page.locator('#timeline-play').click();
    await page.waitForTimeout(600);
    assert.notEqual(await transforms(), before, 'Idle playback moves bound artwork');
    await page.screenshot({ path: '.proof/example-characters.png' });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
