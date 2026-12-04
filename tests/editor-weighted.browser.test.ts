import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

interface BrowserGeometry {
  readonly paths: readonly { readonly commands: string; readonly coordinates: readonly number[] }[];
  readonly box: { readonly x:number; readonly y:number; readonly width:number; readonly height:number };
}
function sameGeometry(actual: BrowserGeometry, expected: BrowserGeometry, label = 'Visible geometry is preserved'): void {
  assert.equal(actual.paths.length,expected.paths.length,label);
  for (const [index,path] of actual.paths.entries()) {
    const reference = expected.paths[index]!;
    assert.equal(path.commands,reference.commands,label);
    assert.equal(path.coordinates.length,reference.coordinates.length,label);
    path.coordinates.forEach((value,i) => assert.ok(Math.abs(value-reference.coordinates[i]!) < 1e-8,label));
  }
  for (const key of ['x','y','width','height'] as const) assert.ok(Math.abs(actual.box[key]-expected.box[key]) < 1e-5,label);
}

async function select(page: Page, name: string) {
  const row = page.locator('#hierarchy').getByRole('treeitem', {name, exact: true});
  await row.locator(':scope > .tree-row').click();
  return (await row.getAttribute('data-node-id'))!;
}
async function draw(page: Page, start: number, end: number) {
  const points = await page.locator('#stage-camera').evaluate((element, range) => {
    const matrix = (element as SVGGraphicsElement).getScreenCTM()!;
    return range.map(x => { const point = new DOMPoint(x, 110).matrixTransform(matrix); return {x:point.x,y:point.y}; });
  }, [start,end]);
  await page.mouse.move(points[0]!.x,points[0]!.y); await page.mouse.down();
  await page.mouse.move(points[1]!.x,points[1]!.y,{steps:4}); await page.mouse.up();
}
async function field(page: Page, selector: string, value: string) {
  await page.locator(selector).fill(value); await page.locator(selector).press('Enter');
}
async function geometry(page: Page, id: string): Promise<BrowserGeometry> {
  return page.locator(`#stage [data-node-id="${id}"]`).evaluate(element => ({
    paths: [...element.querySelectorAll('path')].map(path => {
      const d = path.getAttribute('d')!;
      return {commands:(d.match(/[MLZ]/g) ?? []).join(''),coordinates:(d.match(/[-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number)};
    }),
    box: (() => { const b = (element as SVGGraphicsElement).getBBox(); return {x:b.x,y:b.y,width:b.width,height:b.height}; })(),
  }));
}

test('acceptance arm binds, bends, resets, regenerates and rebinds through real controls', {timeout:30000}, async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    const marker = await select(page,'Unbound marker');
    const markerRest = await page.locator(`#stage [data-node-id="${marker}"]`).evaluate(element => {
      const m = (element as SVGGraphicsElement).getCTM()!; return [m.a,m.b,m.c,m.d,m.e,m.f];
    });
    await page.locator('#new-root-bone').click(); await draw(page,60,140);
    await page.locator('#tool-bone').click(); await draw(page,140,220);
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    assert.equal(bones.length,2);
    const arm = await select(page,'Continuous arm');
    const original = await page.locator(`#stage [data-node-id="${arm}"]`).getAttribute('d');
    await page.locator('#bind-weighted').click();
    assert.match(await page.locator('#weighted-status').innerText(),/1 weighted paths/);
    const rest = await geometry(page,arm);
    await page.locator('#weighted-spacing').fill('32'); await page.locator('#bind-weighted').click();
    assert.equal(await page.locator('#deformation-warning').isVisible(),true,'Poor sampling is surfaced on the stage');
    await page.locator('#undo').click();
    sameGeometry(await geometry(page,arm),rest);
    await page.locator('#toggle-mesh').click();
    assert.ok(await page.locator('#mesh-overlay circle').count() > 30);
    const coarseCount = await page.locator('#mesh-overlay circle').count();
    await page.locator('#weighted-spacing').fill('2'); await page.locator('#bind-weighted').click();
    assert.ok(await page.locator('#mesh-overlay circle').count() > coarseCount);
    await page.locator('#undo').click();
    sameGeometry(await geometry(page,arm),rest,'Undo density restores fixed contour topology');
    for (const [name,bone] of [['Upper arm',bones[0]!],['Forearm',bones[1]!]] as const) {
      await select(page,name); await page.locator('#binding-bone').selectOption(bone); await page.locator('#bind-rigid').click();
    }
    const hand = await select(page,'Hand');
    await page.locator('#binding-bone').selectOption(bones[1]!); await page.locator('#bind-rigid').click();
    const handRest = await page.locator(`#stage [data-node-id="${hand}"]`).getAttribute('transform');
    await page.locator('#mode-pose').click();
    await page.locator(`#skeleton-tree [data-bone-id="${bones[1]}"] > .tree-row`).click();
    await field(page,'#bone-rotation','60');
    const bent = await geometry(page,arm);
    assert.notDeepEqual(bent.paths,rest.paths,'The continuous elbow deforms, not just its matrix');
    assert.ok(bent.box.height > rest.box.height + 30);
    assert.notEqual(await page.locator(`#stage [data-node-id="${hand}"]`).getAttribute('transform'),handRest);
    await select(page,'Continuous arm');
    assert.equal(await page.locator('#bind-weighted').isDisabled(),true);
    assert.ok(await page.locator('#mesh-overlay circle').count() > 30);
    await mkdir('.proof',{recursive:true});
    assert.deepEqual(await page.locator(`#stage [data-node-id="${marker}"]`).evaluate(element => {
      const m = (element as SVGGraphicsElement).getCTM()!; return [m.a,m.b,m.c,m.d,m.e,m.f];
    }),markerRest,'Unbound artwork stays fixed');
    await page.screenshot({path:'.proof/weighted-arm-bent.png'});
    await page.locator('#toggle-skeleton').click();
    sameGeometry(await geometry(page,arm),bent,'Hiding guides does not disable deformation');
    await page.locator('#reset-pose').click();
    sameGeometry(await geometry(page,arm),rest);
    await page.locator('#mode-setup').click(); await page.locator('#toggle-skeleton').click();
    await page.locator(`#skeleton-tree [data-bone-id="${bones[0]}"] > .tree-row`).click();
    await field(page,'#bone-length','90');
    const rebound = await geometry(page,arm);
    sameGeometry(rebound,rest,'Rest rebind does not move the visible sampled artwork');
    await page.locator('#undo').click(); sameGeometry(await geometry(page,arm),rest);
    await page.locator('#redo').click(); sameGeometry(await geometry(page,arm),rebound);
    await select(page,'Continuous arm'); await page.locator('#unbind-weighted').click();
    assert.equal(await page.locator(`#stage [data-node-id="${arm}"]`).getAttribute('d'),original,'Detach restores authored curves/strokes');
    await page.locator('#undo').click(); sameGeometry(await geometry(page,arm),rebound);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});
