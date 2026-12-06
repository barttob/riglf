import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { SHORTCUT_GROUPS } from '../src/editor/shortcuts.ts';

test('keyboard shortcuts window lists every group, filters, and opens from ?, the toolbar and the canvas menu', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    const dialog = page.locator('#shortcuts-dialog');
    const visibleRows = () => dialog.locator('.shortcut-row:not([hidden])').count();

    // "?" from the page opens it with every group and shortcut from the catalog.
    await page.locator('#stage').focus();
    await page.keyboard.press('Shift+?');
    await dialog.and(page.locator('[open]')).waitFor();
    assert.deepEqual(await dialog.locator('.shortcuts-group h3').allTextContents(), SHORTCUT_GROUPS.map(group => group.title));
    assert.equal(await visibleRows(), SHORTCUT_GROUPS.reduce((sum, group) => sum + group.shortcuts.length, 0));
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'shortcuts-filter');

    // Filtering matches actions and key names; groups without matches hide; no match shows a note.
    await page.locator('#shortcuts-filter').fill('undo');
    assert.deepEqual(await dialog.locator('.shortcut-row:not([hidden]) dd').allTextContents(), ['Undo']);
    await page.locator('#shortcuts-filter').fill('f2');
    assert.deepEqual(await dialog.locator('.shortcut-row:not([hidden]) dd').allTextContents(), ['Rename the selected layer or bone']);
    await page.locator('#shortcuts-filter').fill('nothing like this');
    assert.equal(await visibleRows(), 0);
    assert.equal(await page.locator('#shortcuts-empty').isVisible(), true);
    // Typing in the filter (including "?" and tool letters) never triggers editor shortcuts.
    await page.locator('#shortcuts-filter').fill('');
    await page.locator('#shortcuts-filter').press('Shift+?');
    await page.locator('#shortcuts-filter').press('h');
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'true');
    // Escape first clears a non-empty filter (native search field), then closes the window.
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#shortcuts-filter').inputValue(), '');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !(document.getElementById('shortcuts-dialog') as HTMLDialogElement).open);

    // Toolbar button and empty-canvas context menu open it too; reopening clears the filter.
    await page.locator('#shortcuts-button').click();
    await dialog.and(page.locator('[open]')).waitFor();
    assert.equal(await page.locator('#shortcuts-filter').inputValue(), '');
    await page.locator('#close-shortcuts').click();
    await page.locator('#stage').click({ button: 'right' });
    await page.locator('.context-menu:popover-open').getByRole('menuitem', { name: /Keyboard shortcuts/ }).click();
    await dialog.and(page.locator('[open]')).waitFor();
    await page.screenshot({ path: '.proof/shortcuts.png' });
    await page.keyboard.press('Escape');

    // The listed tool keys do what the window says.
    await page.locator('#empty-example').click();
    await page.locator('#status').filter({ hasText: 'Opened example' }).waitFor();
    await page.locator('#mode-setup').click();
    await page.locator('#stage').focus();
    for (const [key, tool] of [['h', 'pan'], ['r', 'rotate'], ['s', 'scale'], ['b', 'bone'], ['v', 'select']] as const) {
      await page.keyboard.press(key);
      assert.equal(await page.locator('#tool-' + tool).getAttribute('aria-pressed'), 'true', key);
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
