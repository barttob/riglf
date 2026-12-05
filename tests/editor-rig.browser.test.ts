import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

async function withRigEditor(run: (page:Page) => Promise<void>): Promise<void> {
  const server = await startEditorServer();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({viewport:{width:1600,height:1040},deviceScaleFactor:1});
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/stroked-arm.svg',import.meta.url)));
    await page.locator('#status').filter({hasText:'Imported'}).waitFor();
    await run(page);
    assert.deepEqual(errors,[]);
  } finally { try { await browser?.close(); } finally { await server.close(); } }
}
async function screenPoint(page:Page,x:number,y:number) {
  return page.locator('#stage-camera').evaluate((element,p) => {
    const m = (element as SVGGraphicsElement).getScreenCTM();
    if (!m) throw new Error('Missing stage camera');
    const result = new DOMPoint(p.x,p.y).matrixTransform(m); return {x:result.x,y:result.y};
  },{x,y});
}
async function draw(page:Page,start:{x:number;y:number},end:{x:number;y:number},cancel=false): Promise<void> {
  const a = await screenPoint(page,start.x,start.y),b = await screenPoint(page,end.x,end.y);
  await page.mouse.move(a.x,a.y); await page.mouse.down();
  await page.mouse.move(b.x,b.y,{steps:5});
  if (cancel) await page.keyboard.press('Escape');
  await page.mouse.up();
}
async function boneIds(page:Page): Promise<string[]> {
  return page.locator('#skeleton-tree [role="treeitem"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!));
}
async function waitBones(page:Page,count:number): Promise<void> {
  await page.waitForFunction(count => document.querySelectorAll('#skeleton-tree [role="treeitem"]').length === count,count);
}
async function choose(page:Page,id:string): Promise<void> {
  await page.locator('#skeleton-tree [data-bone-id="'+id+'"] > .tree-row').click();
  await page.locator('#bone-name').waitFor();
}
async function rename(page:Page,name:string): Promise<void> {
  await page.locator('#bone-name').fill(name); await page.locator('#bone-name').press('Enter');
  await page.locator('#selection-name').filter({hasText:name}).waitFor();
}
async function point(page:Page,id:string,part:'joint'|'tip'): Promise<{x:number;y:number}> {
  return page.locator('#skeleton-overlay circle[data-bone-id="'+id+'"][data-bone-part="'+part+'"]').first().evaluate(element => {
    const shape = element as SVGGraphicsElement,box = shape.getBBox();
    const screen = shape.getScreenCTM(),camera = document.getElementById('stage-camera') as unknown as SVGGraphicsElement;
    if (!screen || !camera.getScreenCTM()) throw new Error('Missing bone transform');
    const p = new DOMPoint(box.x+box.width/2,box.y+box.height/2).matrixTransform(screen).matrixTransform(camera.getScreenCTM()!.inverse());
    return {x:p.x,y:p.y};
  });
}
function near(actual:{x:number;y:number},expected:{x:number;y:number}): void {
  assert.ok(Math.hypot(actual.x-expected.x,actual.y-expected.y) < 0.1,JSON.stringify({actual,expected}));
}
async function artwork(page:Page): Promise<unknown> {
  return page.locator('#stage [data-node-id]').evaluateAll(elements => elements.map(element => ({
    id:element.getAttribute('data-node-id'),transform:element.getAttribute('transform'),path:element.getAttribute('d'),
    opacity:element.getAttribute('opacity'),clip:element.getAttribute('clip-path'),
  })));
}

test('draw a connected skeleton, pose a parent, hide/show, and reset without changing artwork or rest', {timeout:30000},async () => {
  await withRigEditor(async page => {
    const originalArt = await artwork(page);
    await page.locator('#new-root-bone').click();
    await draw(page,{x:40,y:80},{x:100,y:80}); await waitBones(page,1);
    const root = (await boneIds(page))[0]!;
    await rename(page,'Upper arm');
    await draw(page,{x:100,y:80},{x:150,y:80}); await waitBones(page,2);
    const child = (await boneIds(page)).find(id => id !== root)!;
    await rename(page,'Forearm');
    assert.equal(await page.locator('#bone-parent').inputValue(),root);
    near(await point(page,root,'joint'),{x:40,y:80}); near(await point(page,root,'tip'),{x:100,y:80});
    near(await point(page,child,'joint'),{x:100,y:80}); near(await point(page,child,'tip'),{x:150,y:80});
    await page.locator('#mode-pose').click();
    assert.equal(await page.locator('#mode-pose').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('#new-root-bone').isDisabled(),true);
    assert.equal(await page.locator('#bone-length').isDisabled(),false);
    await choose(page,root);
    await page.locator('#bone-rotation').fill('90'); await page.locator('#bone-rotation').press('Enter');
    near(await point(page,root,'joint'),{x:40,y:80}); near(await point(page,root,'tip'),{x:40,y:140});
    near(await point(page,child,'joint'),{x:40,y:140}); near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#bone-length').fill('90'); await page.locator('#bone-length').press('Enter');
    near(await point(page,root,'tip'),{x:40,y:170});
    near(await point(page,child,'joint'),await point(page,root,'tip'));
    await page.locator('#undo').click();
    near(await point(page,root,'tip'),{x:40,y:140});
    await page.locator('#tool-select').click();
    await draw(page,{x:40,y:140},{x:70,y:180});
    near(await point(page,root,'tip'),{x:70,y:180});
    near(await point(page,child,'joint'),await point(page,root,'tip'));
    await page.locator('#undo').click();
    near(await point(page,root,'tip'),{x:40,y:140});
    assert.deepEqual(await artwork(page),originalArt,'Bones remain unbound: posing must not change imported artwork');
    await page.locator('#mode-setup').click();
    near(await point(page,root,'tip'),{x:100,y:80}); near(await point(page,child,'tip'),{x:150,y:80});
    assert.ok(Math.abs(Number(await page.locator('#bone-rotation').inputValue())) < 0.01,'Setup still shows authored rest rotation');
    await page.locator('#mode-pose').click();
    near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#toggle-skeleton').click();
    assert.equal(await page.locator('#skeleton-overlay').isVisible(),false);
    assert.equal(await page.locator('#bone-rotation').isDisabled(),true);
    await page.locator('#toggle-skeleton').click();
    near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#reset-pose').click();
    near(await point(page,root,'tip'),{x:100,y:80}); near(await point(page,child,'tip'),{x:150,y:80});
    await page.locator('#undo').click(); near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#redo').click(); near(await point(page,child,'tip'),{x:150,y:80});
    assert.deepEqual(await artwork(page),originalArt);
    await page.locator('#mode-setup').click(); await page.locator('#tool-select').click();
    await page.locator('#skeleton-overlay circle[data-bone-id="'+root+'"][data-bone-part="joint"]').click();
    assert.match(await page.locator('#inspector-panel').innerText(),/joint/i,'Joints can be selected independently of bodies');
  });
});

test('length, parenting, safe names, subtree deletion and cancelled drafts share structural undo', {timeout:30000},async () => {
  await withRigEditor(async page => {
    const originalArt = await artwork(page);
    await page.locator('#new-root-bone').click(); await draw(page,{x:40,y:80},{x:100,y:80}); await waitBones(page,1);
    const root = (await boneIds(page))[0]!; await rename(page,'Root');
    await draw(page,{x:100,y:80},{x:150,y:80}); await waitBones(page,2);
    const child = (await boneIds(page)).find(id => id !== root)!; await rename(page,'Child');
    await choose(page,root);
    const descendantOption = page.locator('#bone-parent option[value="'+child+'"]');
    assert.equal(await descendantOption.isDisabled(),true,'A descendant cannot become the parent');
    await page.locator('#bone-length').fill('90'); await page.locator('#bone-length').press('Enter');
    near(await point(page,root,'tip'),{x:130,y:80}); near(await point(page,child,'joint'),{x:130,y:80});
    near(await point(page,child,'tip'),{x:180,y:80});
    await page.locator('#undo').click(); near(await point(page,child,'joint'),{x:100,y:80});
    await page.locator('#redo').click(); near(await point(page,child,'joint'),{x:130,y:80});
    await page.locator('#new-root-bone').click(); await draw(page,{x:190,y:110},{x:230,y:110}); await waitBones(page,3);
    const detached = (await boneIds(page)).find(id => id !== root && id !== child)!;
    await page.locator('#undo').click(); await waitBones(page,2);
    await page.locator('#redo').click(); await waitBones(page,3);
    assert.ok((await boneIds(page)).includes(detached),'Undo/redo restores stable bone identity');
    const hostileName = '<img src=x onerror=alert(1)> & root';
    await rename(page,hostileName);
    assert.equal(await page.locator('#skeleton-tree img, #inspector-panel img, #skeleton-tree [onerror]').count(),0);
    await choose(page,child);
    const before = await point(page,child,'joint'),tip = await point(page,child,'tip');
    await page.locator('#bone-parent').selectOption(detached);
    assert.equal(await page.locator('#bone-parent').inputValue(),detached);
    near(await point(page,child,'joint'),before); near(await point(page,child,'tip'),tip);
    await choose(page,detached);
    assert.equal(await page.locator('#bone-parent option[value="'+child+'"]').isDisabled(),true);
    await page.locator('#delete-bone').click(); await waitBones(page,1);
    assert.deepEqual(await boneIds(page),[root]);
    await page.locator('#undo').click(); await waitBones(page,3);
    assert.ok((await boneIds(page)).includes(child)); assert.ok((await boneIds(page)).includes(detached));
    await page.locator('#redo').click(); await waitBones(page,1);
    await choose(page,root);
    const beforeHiddenDelete = await page.locator('#undo').getAttribute('title');
    await page.locator('#toggle-skeleton').click();
    await page.keyboard.press('Delete');
    assert.deepEqual(await boneIds(page),[root],'A hidden skeleton protects the selected bone from keyboard deletion');
    assert.equal(await page.locator('#undo').getAttribute('title'),beforeHiddenDelete);
    assert.equal(await page.locator('#status').innerText(),'Show the skeleton to edit bones.');
    await page.locator('#toggle-skeleton').click();
    await page.locator('#new-root-bone').click();
    const history = await page.locator('#undo').getAttribute('title');
    await draw(page,{x:30,y:20},{x:70,y:20},true);
    await waitBones(page,1); assert.equal(await page.locator('#undo').getAttribute('title'),history,'Cancelled draft records no bone or undo entry');
    assert.deepEqual(await artwork(page),originalArt);
  });
});

test('a detached child joint dropped near its parent tip snaps back on and follows parent length again', {timeout:30000},async () => {
  await withRigEditor(async page => {
    await page.locator('#new-root-bone').click(); await draw(page,{x:60,y:110},{x:140,y:110});
    await page.locator('#tool-bone').click(); await draw(page,{x:140,y:110},{x:220,y:110});
    const [parent,child] = await boneIds(page);
    await page.locator('#tool-select').click();
    const joint = page.locator(`#skeleton-overlay [data-bone-id="${child}"][data-bone-part="joint"]`);
    const tip = page.locator(`#skeleton-overlay [data-bone-id="${parent}"][data-bone-part="tip"]`);
    const position = async (locator: typeof joint) => ({x:Number(await locator.getAttribute('cx')),y:Number(await locator.getAttribute('cy'))});
    // Detach by 30 units, then drop just off the tip: it snaps exactly onto it.
    await draw(page,{x:140,y:110},{x:140,y:140});
    assert.ok(Math.abs((await position(joint)).y-140) < 1e-4,'Drag detaches the joint by 30 units (pointer mapping is zoom-dependent float)');
    await draw(page,{x:140,y:140},{x:140.6,y:110.5});
    const snapped = await position(joint),tipPoint = await position(tip);
    assert.ok(Math.abs(snapped.x-tipPoint.x) < 1e-9 && Math.abs(snapped.y-tipPoint.y) < 1e-9,'Joint lands exactly on the parent tip');
    const body = await screenPoint(page,100,110); await page.mouse.click(body.x,body.y);
    assert.equal(await page.locator('#bone-name').inputValue(),'Bone 1');
    await page.locator('#bone-length').fill('100'); await page.locator('#bone-length').press('Enter');
    const moved = await position(joint),longer = await position(tip);
    assert.ok(moved.x > snapped.x+19,'The parent got longer');
    assert.ok(Math.abs(moved.x-longer.x) < 1e-6 && Math.abs(moved.y-longer.y) < 1e-6,'The reconnected child follows the longer parent');
  });
});
