import { importSvg } from '../import/svg.ts';
import type { ImportIssue, SceneNode, SvgScene } from '../scene/types.ts';
import { ArtworkStage } from './stage.ts';
import type { EditorTool } from './stage.ts';
import { installPanelResizers } from './panels.ts';

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error('Missing workspace element '+id);
  return value as T;
}
function make<K extends keyof HTMLElementTagNameMap>(tag: K,className = '',text?: string): HTMLElementTagNameMap[K] {
  const value = document.createElement(tag); value.className = className;
  if (text !== undefined) value.textContent = text;
  return value;
}
const format = (value: number) => value.toLocaleString('en-US',{maximumFractionDigits:3});
const abort = new AbortController();
const signal = abort.signal;
const hierarchy = element('hierarchy');
const inspector = element('inspector-content');
const fileInput = element<HTMLInputElement>('svg-file');
const importButton = element<HTMLButtonElement>('import-svg');
const artboardButton = element<HTMLButtonElement>('artboard-context');
const reportButton = element<HTMLButtonElement>('report-trigger');
const reportDialog = element<HTMLDialogElement>('import-report');
const status = element('status');
const nodes = new Map<string,SceneNode>();
const parents = new Map<string,string|null>();
const hidden = new Map<string,boolean>();
const rows = new Map<string,HTMLElement>();
const expanded = new Set<string>();
let documentState: {scene:SvgScene;originalSource:string;filename:string} | null = null;
let selected: string | null = null;
let focused: string | null = null;
let lastReport: readonly ImportIssue[] = [];
let reportFilename = '';

const stage = new ArtworkStage(element('stage-host'),{
  onSelect:id => selectNode(id),
  onCameraChange:camera => { element<HTMLOutputElement>('zoom-value').value = format(camera.zoom*100)+'%'; },
});
const removeResizers = installPanelResizers(element('workspace'),element('layers-panel'),element('inspector-panel'),
  element('layers-separator'),element('inspector-separator'));

function selectNode(id: string | null,focusTree = false): void {
  if (id !== null && !nodes.has(id)) return;
  selected = id;
  let changed = false;
  if (id) {
    focused = id;
    let parent = parents.get(id);
    while (parent) { if (!expanded.has(parent)) { expanded.add(parent); changed = true; } parent = parents.get(parent); }
  }
  if (changed) renderTree();
  for (const [key,row] of rows) {
    row.setAttribute('aria-selected',String(key === selected));
    row.tabIndex = key === focused ? 0 : -1;
  }
  stage.select(id);
  artboardButton.setAttribute('aria-pressed',String(id === documentState?.scene.root.id));
  renderInspector();
  if (id) status.textContent = 'Selected '+nodes.get(id)!.name+(hidden.get(id) ? ' · Hidden in SVG' : '');
  else if (documentState) status.textContent = 'Selection cleared · '+documentState.filename;
  if (focusTree && id) rows.get(id)?.focus({preventScroll:true});
  if (id) rows.get(id)?.scrollIntoView({block:'nearest'});
}

function renderTree(): void {
  const active = document.activeElement?.closest<HTMLElement>('[role="treeitem"]')?.dataset.nodeId;
  rows.clear();
  if (!documentState) return;
  function item(node: SceneNode,depth: number): HTMLElement {
    const entry = make('div','tree-item'); entry.setAttribute('role','treeitem');
    entry.dataset.nodeId = node.id; entry.setAttribute('aria-label',node.name);
    entry.setAttribute('aria-level',String(depth+1)); entry.setAttribute('aria-selected',String(selected === node.id));
    entry.tabIndex = focused === node.id ? 0 : -1;
    const row = make('div','tree-row'+(hidden.get(node.id) ? ' tree-hidden' : ''));
    row.style.setProperty('--depth',String(depth));
    if (node.kind === 'group' && node.children.length) {
      const open = expanded.has(node.id);
      entry.setAttribute('aria-expanded',String(open));
      const disclosure = make('button','tree-disclosure',open ? '▾' : '▸'); disclosure.type = 'button'; disclosure.tabIndex = -1;
      disclosure.setAttribute('aria-label',(open ? 'Collapse ' : 'Expand ')+node.name);
      disclosure.addEventListener('click',event => {
        event.stopPropagation();
        if (expanded.has(node.id)) expanded.delete(node.id); else expanded.add(node.id);
        focused = node.id; renderTree(); rows.get(node.id)?.focus({preventScroll:true});
      });
      row.append(disclosure);
    } else row.append(make('span','tree-spacer'));
    const icon = make('span','tree-icon '+(node.kind === 'path' ? 'path' : 'group')); icon.setAttribute('aria-hidden','true');
    row.append(icon,make('span','tree-label',node.name));
    if (hidden.get(node.id)) { const note = make('span','hidden-tag','hidden'); note.setAttribute('aria-hidden','true'); row.append(note); }
    entry.append(row); rows.set(node.id,entry);
    if (node.kind === 'group' && expanded.has(node.id)) {
      const children = make('div','tree-children'); children.setAttribute('role','group');
      for (const child of node.children) children.append(item(child,depth+1));
      entry.append(children);
    }
    return entry;
  }
  hierarchy.replaceChildren(item(documentState.scene.root,0));
  if (!focused || !rows.has(focused)) {
    focused = documentState.scene.root.id; rows.get(focused)!.tabIndex = 0;
  }
  if (active && rows.has(active)) rows.get(active)!.focus({preventScroll:true});
}

hierarchy.addEventListener('click',event => {
  const row = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
  if (row?.dataset.nodeId) selectNode(row.dataset.nodeId,true);
},{signal});
hierarchy.addEventListener('keydown',event => {
  const row = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
  const id = row?.dataset.nodeId;
  if (!id || !nodes.has(id)) return;
  const node = nodes.get(id)!;
  const ordered = [...rows.keys()]; const index = ordered.indexOf(id);
  let target: string | undefined;
  switch (event.key) {
    case 'ArrowDown': target = ordered[Math.min(ordered.length-1,index+1)]; break;
    case 'ArrowUp': target = ordered[Math.max(0,index-1)]; break;
    case 'Home': target = ordered[0]; break;
    case 'End': target = ordered.at(-1); break;
    case 'ArrowRight':
      if (node.kind === 'group' && node.children.length) {
        if (!expanded.has(id)) { expanded.add(id); renderTree(); rows.get(id)?.focus({preventScroll:true}); }
        else target = node.children[0]!.id;
      }
      break;
    case 'ArrowLeft':
      if (node.kind === 'group' && expanded.has(id)) { expanded.delete(id); renderTree(); rows.get(id)?.focus({preventScroll:true}); }
      else target = parents.get(id) ?? undefined;
      break;
    case 'Enter': case ' ': target = id; break;
    default: return;
  }
  event.preventDefault(); event.stopPropagation();
  if (target) selectNode(target,true);
},{signal});

function section(title: string): HTMLElement {
  const result = make('section','inspector-section'); result.append(make('h3','',title)); return result;
}
function properties(fields: readonly (readonly [string,string|HTMLElement])[]): HTMLElement {
  const result = make('dl','properties');
  for (const [label,value] of fields) {
    const detail = make('dd'); if (typeof value === 'string') detail.textContent = value; else detail.append(value);
    result.append(make('dt','',label),detail);
  }
  return result;
}
function paintValue(paint: string|null): HTMLElement {
  const result = make('span','paint-value'); const swatch = make('span','paint-swatch');
  if (paint !== null) swatch.style.backgroundColor = paint;
  swatch.setAttribute('aria-hidden','true'); result.append(swatch,make('span','',paint ?? 'None')); return result;
}
function renderInspector(): void {
  if (!selected || !documentState) {
    const empty = make('div','inspector-empty'); const heading = make('h3','','Nothing selected'); heading.id = 'selection-name';
    empty.append(make('div','selection-symbol'),heading,make('p','','Select artwork on the canvas or in the layer hierarchy to inspect it.'));
    inspector.replaceChildren(empty); return;
  }
  const node = nodes.get(selected)!; const artboard = node.id === documentState.scene.root.id;
  const identity = make('section','inspector-section'); const heading = make('div','selection-heading');
  const name = make('h3','',node.name); name.id = 'selection-name';
  heading.append(name,make('span','node-kind',artboard ? 'Artboard' : node.kind === 'group' ? 'Group' : node.sourceKind));
  identity.append(heading,make('p','selection-note',hidden.get(node.id) ? 'Hidden by the SVG or an ancestor.' : 'Selected in this local document.'));
  const position = section(artboard ? 'Artboard' : 'Bounds in artboard');
  const bounds = stage.selectionBounds();
  if (artboard) position.append(properties([['Width',format(documentState.scene.width)],['Height',format(documentState.scene.height)],['Scaling',documentState.scene.preserveAspectRatio]]));
  else if (bounds) position.append(properties([['X',format(bounds.x)],['Y',format(bounds.y)],['Width',format(bounds.width)],['Height',format(bounds.height)]]));
  else position.append(make('p','selection-note','No visible bounds for this item.'));
  const transform = section('Local transform'); const grid = make('div','matrix-grid');
  for (const [index,label] of ['a','b','c','d','x','y'].entries()) {
    const field = make('div','matrix-value'); field.append(make('span','',label),make('span','',format(node.transform[index]!))); grid.append(field);
  }
  transform.append(grid);
  const appearance = section('Appearance'); appearance.append(properties([
    ['Fill',paintValue(node.paint.fill)],['Fill rule',node.paint.fillRule],['Fill opacity',format(node.paint.fillOpacity*100)+'%'],
    ['Stroke',paintValue(node.paint.stroke)],['Stroke width',format(node.paint.strokeWidth)],
    ['Opacity',format(node.opacity*100)+'%'],['Visibility',hidden.get(node.id) ? 'Hidden' : 'Shown'],
    ['Local clip',node.clipPath === null ? 'None' : documentState.scene.clipPaths.find(clip => clip.id === node.clipPath)!.sourceId],
  ]));
  if (node.paint.stroke !== null) appearance.append(properties([
    ['Line cap',node.paint.lineCap],['Line join',node.paint.lineJoin],['Dashes',node.paint.dashArray.length ? node.paint.dashArray.map(format).join(', ') : 'None'],
  ]));
  const source = section('Source details'); source.append(properties([
    ['Source ID',node.sourceId || 'None'],['Scene ID',node.id],
    [node.kind === 'path' ? 'Commands' : 'Children',String(node.kind === 'path' ? node.commands.length : node.children.length)],
  ]));
  inspector.replaceChildren(identity,position,transform,appearance,source);
}

function setTool(value: EditorTool): void {
  stage.setTool(value);
  element('tool-select').setAttribute('aria-pressed',String(value === 'select'));
  element('tool-pan').setAttribute('aria-pressed',String(value === 'pan'));
  element('tool-hint').textContent = value === 'select' ? 'Select · Click artwork or a layer' : 'Hand · Drag to move the view';
}
element('tool-select').addEventListener('click',() => setTool('select'),{signal});
element('tool-pan').addEventListener('click',() => setTool('pan'),{signal});
element('zoom-fit').addEventListener('click',() => stage.fit(),{signal});
element('zoom-in').addEventListener('click',() => stage.zoomBy(1.25),{signal});
element('zoom-out').addEventListener('click',() => stage.zoomBy(0.8),{signal});
artboardButton.addEventListener('click',() => { if (documentState) selectNode(documentState.scene.root.id); },{signal});
window.addEventListener('keydown',event => {
  if (event.ctrlKey || event.metaKey || event.altKey || reportDialog.open) return;
  const target = event.target as Element;
  if (target.closest('input,textarea,select,[contenteditable="true"]')) return;
  switch (event.key.toLowerCase()) {
    case 'v': setTool('select'); break;
    case 'h': setTool('pan'); break;
    case 'f': if (documentState) stage.fit(); break;
    case 'escape': selectNode(null); break;
    default: return;
  }
  event.preventDefault();
},{signal});

function showReport(): void {
  element('report-title').textContent = lastReport.some(issue => issue.severity === 'error') ? 'Import blocked' : 'Import notes';
  element('report-summary').textContent = reportFilename+' · '+lastReport.length+' reported item'+(lastReport.length === 1 ? '' : 's');
  const list = element('report-list'); list.replaceChildren();
  for (const issue of lastReport) {
    const item = make('li','report-issue '+issue.severity);
    item.append(make('h3','',issue.message),make('code','',issue.location+' · '+issue.code),make('p','',issue.suggestion));
    list.append(item);
  }
  if (!reportDialog.open) reportDialog.showModal();
}
reportButton.addEventListener('click',showReport,{signal});
element('close-report').addEventListener('click',() => reportDialog.close(),{signal});
importButton.addEventListener('click',() => fileInput.click(),{signal});
fileInput.addEventListener('change',async () => {
  const file = fileInput.files?.[0]; if (!file) return;
  importButton.disabled = true; status.textContent = 'Reading '+file.name+'…';
  reportFilename = file.name;
  try {
    if (file.size > 8_000_000) throw new Error('File exceeds the 8 MB read limit; reduce it to at most 2,000,000 SVG source characters.');
    const result = importSvg(await file.text());
    lastReport = result.report; reportButton.hidden = result.report.length === 0;
    if (result.status === 'blocked') {
      status.textContent = 'Import blocked'+(documentState ? ' · Previous artwork preserved.' : ' · Fix the source and retry.');
      showReport(); return;
    }
    documentState = {scene:result.scene,originalSource:result.originalSource,filename:file.name};
    nodes.clear(); parents.clear(); hidden.clear(); expanded.clear();
    function index(node: SceneNode,parent: string|null,ancestorHidden: boolean,depth: number): void {
      nodes.set(node.id,node); parents.set(node.id,parent); hidden.set(node.id,ancestorHidden || !node.visible);
      if (node.kind === 'group') {
        if (depth < 2) expanded.add(node.id);
        for (const child of node.children) index(child,node.id,ancestorHidden || !node.visible,depth+1);
      }
    }
    index(result.scene.root,null,false,0);
    selected = null; focused = result.scene.root.id;
    stage.setScene(result.scene); stage.select(null);
    renderTree(); renderInspector();
    const name = result.scene.title || file.name.replace(/\.svg$/i,'');
    element('document-name').textContent = file.name;
    document.title = file.name+' · Riglf';
    element('stage-name').textContent = name;
    element('layer-count').textContent = String(nodes.size);
    element('empty-stage').hidden = true;
    element('artboard-size').textContent = format(result.scene.width)+' × '+format(result.scene.height)+' · SVG';
    const labels = make('span'); labels.append(make('strong','',name),make('small','',format(result.scene.width)+' × '+format(result.scene.height)));
    const icon = make('span','artboard-icon'); icon.setAttribute('aria-hidden','true');
    artboardButton.replaceChildren(icon,labels); artboardButton.disabled = false; artboardButton.setAttribute('aria-pressed','false');
    for (const id of ['zoom-fit','zoom-in','zoom-out']) element<HTMLButtonElement>(id).disabled = false;
    status.textContent = 'Imported '+file.name+' · '+nodes.size+' layers'+(lastReport.length ? ' · '+lastReport.length+' import notes' : '');
  } catch (error) {
    lastReport = [{severity:'error',code:'read-error',location:file.name,
      message:error instanceof Error ? error.message : String(error),suggestion:'Check the file, correct the source, then import it again.'}];
    reportButton.hidden = false;
    status.textContent = 'Import failed'+(documentState ? ' · Previous artwork preserved.' : '.');
    showReport();
  } finally { fileInput.value = ''; importButton.disabled = false; }
},{signal});
window.addEventListener('pagehide',() => { abort.abort(); removeResizers(); stage.destroy(); },{once:true});
