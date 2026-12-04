import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

interface VertexWeight { readonly key:string; readonly weight:number }
async function weights(page:Page):Promise<VertexWeight[]> {
  return page.locator('#mesh-overlay circle[data-weight-node]').evaluateAll(elements => elements.map(element => ({
    key: `${element.getAttribute('data-weight-part')}/${element.getAttribute('data-weight-contour')}/${element.getAttribute('data-weight-vertex')}`,
    weight: Number(element.getAttribute('data-weight')),
  })));
}
async function point(page:Page,x:number,y:number) {
  return page.locator('#stage-camera').evaluate((element,point) => {
    const result = new DOMPoint(point.x,point.y).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
    return {x:result.x,y:result.y};
  },{x,y});
}
async function drag(page:Page,start:{x:number;y:number},end:{x:number;y:number},steps=6) {
  await page.mouse.move(start.x,start.y); await page.mouse.down();
  await page.mouse.move(end.x,end.y,{steps}); await page.mouse.up();
}
async function numberField(page:Page,id:string,value:number) {
  await page.locator(id).fill(String(value)); await page.locator(id).press('Tab');
}
async function vertexPoint(page:Page,index:number) {
  return page.locator(`#mesh-overlay circle[data-weight-part="0"][data-weight-contour="0"][data-weight-vertex="${index}"]`).evaluate(element => {
    const point = new DOMPoint(Number(element.getAttribute('cx')),Number(element.getAttribute('cy')))
      .matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
    return {x:point.x,y:point.y};
  });
}
async function normalized(page:Page,bones:readonly string[]) {
  const sums = new Map<string,{sum:number;count:number}>();
  for (const id of bones) {
    await page.locator('#weight-bone').selectOption(id);
    for (const value of await weights(page)) {
      assert.ok(Number.isFinite(value.weight) && value.weight >= 0 && value.weight <= 1);
      const current = sums.get(value.key) ?? {sum:0,count:0};
      current.sum += value.weight; if (value.weight > 0) current.count++;
      sums.set(value.key,current);
    }
  }
  assert.ok(sums.size > 30);
  for (const value of sums.values()) { assert.ok(Math.abs(value.sum-1) < 1e-9); assert.ok(value.count <= 4); }
}

test('real elbow correction supports numeric assignment, swept painting, smoothing and single-stroke undo', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,140,110));
    await page.locator('#tool-bone').click(); await drag(page,await point(page,140,110),await point(page,220,110));
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    assert.equal(bones.length,2);
    const root = bones[0]!,child = bones[1]!;
    const art = page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true});
    const arm = (await art.getAttribute('data-node-id'))!;
    await art.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
    await page.locator('#tool-weights').click(); await page.locator('#weight-bone').selectOption(child);
    assert.ok(await page.locator('#mesh-overlay circle[data-weight]').count() > 30);
    const first = await vertexPoint(page,20),second = await vertexPoint(page,22);
    await page.mouse.click(first.x,first.y); await page.keyboard.down('Shift'); await page.mouse.click(second.x,second.y); await page.keyboard.up('Shift');
    assert.equal(await page.locator('#weight-selection-count').innerText(),'2 selected vertices');
    await page.locator('#weight-value').fill('25'); await page.locator('#weight-value').press('Enter');
    let data = await weights(page);
    assert.ok(Math.abs(data.find(value => value.key === '0/0/20')!.weight-.25) < 1e-9);
    assert.ok(Math.abs(data.find(value => value.key === '0/0/22')!.weight-.25) < 1e-9);
    await normalized(page,bones);
    await page.locator('#weight-remove').click();
    assert.equal((await weights(page)).find(value => value.key === '0/0/20')!.weight,0);
    await page.locator('#weight-select-all').click(); await page.locator('#weight-bone').selectOption(root); await page.locator('#weight-assign').click();
    assert.ok((await weights(page)).every(value => value.weight === 1));
    await page.locator('#mode-pose').click(); await page.locator('#weight-bone').selectOption(child);
    await page.locator('#bone-rotation').fill('60'); await page.locator('#bone-rotation').press('Enter');
    const poor = await page.locator(`#stage [data-node-id="${arm}"]`).evaluate(element => {
      const box = (element as SVGGraphicsElement).getBBox(); return {height:box.height,paths:[...element.querySelectorAll('path')].map(path => path.getAttribute('d'))};
    });
    assert.ok(poor.height < 30,'A deliberately shoulder-only bind cannot bend at the elbow');
    assert.equal(await page.locator('#weight-apply').isDisabled(),true,'Pose inspects weights without editing them');
    await page.locator('#mode-setup').click();
    await page.locator('#weight-clear-selection').click();
    await page.locator('#weight-operation').selectOption('add');
    await numberField(page,'#weight-radius',40); await numberField(page,'#weight-strength',100);
    const zero = await weights(page);
    assert.ok(zero.every(value => value.weight === 0));
    const from = await point(page,145,110),to = await point(page,220,110);
    await drag(page,from,to,12);
    const painted = await weights(page);
    assert.ok(painted.some(value => value.weight > .6)); assert.ok(painted.some(value => value.weight === 0));
    await page.locator('#undo').click(); assert.deepEqual(await weights(page),zero,'One undo rolls back the entire multi-dab stroke');
    await page.mouse.move(from.x,from.y); await page.mouse.down(); await page.mouse.move(to.x,to.y,{steps:4});
    assert.notDeepEqual(await weights(page),zero,'A live stroke actually previews changed weights');
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.deepEqual(await weights(page),zero,'Escape restores all weights');
    await page.locator('#redo').click(); assert.deepEqual(await weights(page),painted,'Cancelled stroke retains redo');
    await page.locator('#weight-operation').selectOption('select');
    const target = await vertexPoint(page,20); await page.mouse.click(target.x,target.y);
    await page.locator('#weight-value').fill('100'); await page.locator('#weight-apply').click();
    data = await weights(page);
    const expected = [19,20,21].reduce((sum,index) => sum+data.find(value => value.key === `0/0/${index}`)!.weight,0)/3;
    await page.locator('#weight-operation').selectOption('smooth'); await numberField(page,'#weight-radius',1);
    const stamp = await vertexPoint(page,20); await page.mouse.click(stamp.x,stamp.y);
    const smoothed = (await weights(page)).find(value => value.key === '0/0/20')!.weight;
    assert.ok(Math.abs(smoothed-expected) < 1e-5,'Smoothing uses neighboring contour influences');
    await page.locator('#undo').click(); assert.equal((await weights(page)).find(value => value.key === '0/0/20')!.weight,1);
    await page.locator('#redo').click();
    await normalized(page,bones);
    await page.locator('#mode-pose').click();
    const correctedHeight = await page.locator(`#stage [data-node-id="${arm}"]`).evaluate(element => (element as SVGGraphicsElement).getBBox().height);
    assert.ok(correctedHeight > poor.height+30,'The corrected forearm bends with the elbow');
    await mkdir('.proof',{recursive:true}); await page.screenshot({path:'.proof/weight-correction.png'});
    const correctedWeights = await weights(page);
    await page.locator('#reset-pose').click();
    assert.deepEqual(await weights(page),correctedWeights,'Reset pose does not reset authored corrections');
    await page.locator('#mode-setup').click();
    await art.getByRole('button',{name:'Lock Continuous arm',exact:true}).click();
    assert.equal(await page.locator('#weight-apply').isDisabled(),true);
    await page.mouse.click(stamp.x,stamp.y); assert.deepEqual(await weights(page),correctedWeights,'Locked meshes cannot be painted');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});
