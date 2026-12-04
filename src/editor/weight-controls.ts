import type { ArtworkDocument } from './document.ts';
import type { RigSelection } from '../rig/authoring.ts';
import { MIN_WEIGHT_BRUSH_RADIUS, MAX_WEIGHT_BRUSH_RADIUS, type WeightBrush, type WeightVertex } from '../rig/weight-edit.ts';
import type { WeightedBinding } from '../rig/weighted.ts';
import type { WeightEditing } from './stage.ts';

export interface WeightControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly isActive: () => boolean;
  readonly onActivate: () => void;
  readonly onSelectBone: (selection: RigSelection) => void;
  readonly onCommand: (label:string, command:(document:ArtworkDocument)=>boolean) => void;
  readonly onViewChange: (inspector:boolean) => void;
  readonly onError: (error:unknown) => void;
}
function make<K extends keyof HTMLElementTagNameMap>(tag:K, className='', text?:string):HTMLElementTagNameMap[K] {
  const element = document.createElement(tag); element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function sameVertex(a:WeightVertex,b:WeightVertex):boolean {
  return a.part === b.part && a.contour === b.contour && a.vertex === b.vertex;
}
/** Vertex references stay meaningful only while spacing and every ring's sample count are unchanged. */
function topologyKey(binding:WeightedBinding|undefined):string {
  return binding ? binding.spacing+'|'+binding.parts.map(part => part.contours.map(ring => ring.length).join(',')).join(';') : '';
}

/** Target mesh, vertex selection and brush settings are editor view state, not project data. */
export class WeightControls {
  private readonly options:WeightControlsOptions;
  private currentDocument:ArtworkDocument|null = null;
  private artworkSelection:readonly string[]|null = null;
  private nodeId:string|null = null;
  private lastBone:string|null = null;
  private binding:WeightedBinding|undefined;
  private topology = '';
  private selected:readonly WeightVertex[] = [];
  private operation:'select'|WeightBrush['operation'] = 'select';
  private radius = 24;
  private strength = 0.35;

  constructor(options:WeightControlsOptions) { this.options = options; }

  private sync():ArtworkDocument|null {
    const model = this.options.getDocument();
    if (model !== this.currentDocument) {
      this.currentDocument = model; this.nodeId = null; this.lastBone = null;
      this.selected = []; this.artworkSelection = null; this.binding = undefined; this.topology = '';
    }
    if (!model) return null;
    if (model.rigSelection) this.lastBone = model.rigSelection.id;
    let target = this.nodeId;
    if (model.selection !== this.artworkSelection && model.selection.length) {
      target = [...model.weightedBindings.keys()].find(id => {
        let parent:string|null|undefined = id;
        while (parent != null) { if (model.selection.includes(parent)) return true; parent = model.parentId(parent); }
        return false;
      }) ?? target;
    }
    this.artworkSelection = model.selection;
    if (!target || !model.weightedBindings.has(target)) target = model.weightedBindings.keys().next().value ?? null;
    if (target !== this.nodeId) { this.nodeId = target; this.selected = []; }
    const binding = target ? model.weightedBindings.get(target) : undefined;
    if (binding !== this.binding) {
      // Weight edits, transforms and rest rebinds keep sample order; regeneration and its undo may not.
      const topology = topologyKey(binding);
      if (topology !== this.topology) this.selected = [];
      this.binding = binding; this.topology = topology;
    }
    return model;
  }

  activate():void {
    const model = this.sync();
    if (!model || model.rigSelection || !model.rig.bones.length) return;
    const id = model.rig.bones.find(bone => bone.id === this.lastBone)?.id ?? model.rig.bones[0]!.id;
    this.options.onSelectBone({id,part:'bone'});
  }

  context():WeightEditing|null {
    const model = this.sync();
    if (!model?.rigSelection || !this.nodeId) return null;
    return {nodeId:this.nodeId,boneId:model.rigSelection.id,vertices:this.selected,
      brush:this.operation === 'select' ? null : {operation:this.operation,radius:this.radius,strength:this.strength}};
  }

  selectVertex(vertex:WeightVertex|null,additive:boolean):void {
    this.sync();
    if (!vertex) { if (!additive) this.selected = []; }
    else if (additive) this.selected = this.selected.some(ref => sameVertex(ref,vertex))
      ? this.selected.filter(ref => !sameVertex(ref,vertex)) : [...this.selected,vertex];
    else this.selected = [vertex];
    this.options.onViewChange(true);
  }

  inspector():HTMLElement|null {
    const model = this.sync();
    if (!model?.weightedBindings.size || !this.nodeId) return null;
    const section = make('section','inspector-section weight-correction');
    section.id = 'weight-correction'; section.append(make('h3','','Weight correction'));
    if (!this.options.isActive()) {
      const enter = make('button','quiet-button','Edit weights'); enter.type = 'button'; enter.id = 'edit-weights';
      enter.addEventListener('click',this.options.onActivate); section.append(enter);
      section.append(make('p','selection-note','Select a bone to inspect its influences; use Weights to select vertices or paint.'));
      return section;
    }
    const binding = model.weightedBindings.get(this.nodeId)!;
    const boneId = model.rigSelection?.id ?? '';
    const meshLabel = make('label','edit-field','Weighted artwork'),mesh = make('select'); mesh.id = 'weight-artwork';
    for (const id of model.weightedBindings.keys()) {
      const option = make('option','',model.nodes.get(id)!.name); option.value = id; mesh.append(option);
    }
    mesh.value = this.nodeId;
    mesh.addEventListener('change',() => { this.nodeId = mesh.value; this.selected = []; this.options.onViewChange(true); });
    meshLabel.append(mesh); section.append(meshLabel);
    const boneLabel = make('label','edit-field','Selected bone'),bone = make('select'); bone.id = 'weight-bone';
    const placeholder = make('option','','Choose a bone'); placeholder.value = ''; bone.append(placeholder);
    for (const definition of model.rig.bones) {
      const option = make('option','',definition.name); option.value = definition.id; bone.append(option);
    }
    bone.value = boneId;
    bone.addEventListener('change',() => { if (bone.value) this.options.onSelectBone({id:bone.value,part:'bone'}); });
    boneLabel.append(bone); section.append(boneLabel);
    let clipped = false;
    for (let id:string|null|undefined = this.nodeId; id != null; id = model.parentId(id)) {
      if (model.nodes.get(id)!.clipPath !== null) clipped = true;
    }
    const editable = model.mode === 'setup' && !!boneId && !model.isHidden(this.nodeId) && !model.isLocked(this.nodeId) && !clipped;
    const legend = make('div','weight-legend'); legend.append(make('span','','0%'),make('span','','Selected bone influence'),make('span','','100%')); section.append(legend);
    const count = make('p','selection-note',`${this.selected.length} selected vertices`); count.id = 'weight-selection-count'; section.append(count);
    const selection = make('div','binding-actions');
    const allVertices = binding.parts.flatMap((part,p) => part.contours.flatMap((ring,c) => ring.map((_,v) => ({part:p,contour:c,vertex:v}))));
    for (const [label,id,refs] of [['Select all','weight-select-all',allVertices],['Clear','weight-clear-selection',[]]] as const) {
      const button = make('button','quiet-button',label); button.type = 'button'; button.id = id;
      button.addEventListener('click',() => { this.selected = refs; this.options.onViewChange(true); }); selection.append(button);
    }
    section.append(selection);
    const selectedWeights = this.selected.map(ref => binding.parts[ref.part]!.contours[ref.contour]![ref.vertex]!.influences);
    const paletteIndex = binding.boneIds.indexOf(boneId);
    const values = selectedWeights.map(influences => influences.find(influence => influence.bone === paletteIndex)?.weight ?? 0);
    const numericLabel = make('label','edit-field','Selected bone weight (%)'),numeric = make('input');
    numeric.type = 'number'; numeric.id = 'weight-value'; numeric.min = '0'; numeric.max = '100'; numeric.step = '1';
    const common = values[0];
    numeric.value = common !== undefined && values.every(value => Math.abs(value-common) < 1e-10) ? String(Number((common*100).toFixed(6))) : '';
    numeric.placeholder = values.length ? 'Mixed' : 'Select vertices'; numeric.disabled = !editable || !this.selected.length;
    numericLabel.append(numeric); section.append(numericLabel);
    const apply = (weight:number) => {
      const target = this.nodeId!,refs = this.selected;
      this.options.onCommand('Vertex influences updated.',document => document.setVertexWeight(target,boneId,refs,weight));
    };
    const actions = make('div','binding-actions');
    const set = make('button','quiet-button','Set weight'); set.type = 'button'; set.id = 'weight-apply';
    set.disabled = !editable || !this.selected.length;
    const commit = () => {
      if (set.disabled) return;
      const value = Number(numeric.value);
      if (!numeric.value.trim() || !Number.isFinite(value) || value < 0 || value > 100) {
        numeric.setAttribute('aria-invalid','true'); this.options.onError(new Error('Weight must be between 0 and 100 percent')); return;
      }
      apply(value/100);
    };
    set.addEventListener('click',commit);
    numeric.addEventListener('keydown',event => { if (event.key === 'Enter') { event.preventDefault(); commit(); } });
    const assign = make('button','quiet-button','Assign fully'); assign.type = 'button'; assign.id = 'weight-assign'; assign.disabled = set.disabled;
    assign.addEventListener('click',() => { if (!assign.disabled) apply(1); });
    const remove = make('button','quiet-button','Remove influence'); remove.type = 'button'; remove.id = 'weight-remove'; remove.disabled = set.disabled;
    remove.addEventListener('click',() => { if (!remove.disabled) apply(0); });
    actions.append(set,assign,remove); section.append(actions);
    if (selectedWeights.length) {
      const list = make('dl','properties weight-influences'); list.id = 'weight-influences';
      binding.boneIds.forEach((id,index) => {
        const mean = selectedWeights.reduce((sum,influences) => sum+(influences.find(influence => influence.bone === index)?.weight ?? 0),0)/selectedWeights.length;
        if (mean > 0) list.append(make('dt','',model.rig.bones.find(definition => definition.id === id)!.name),make('dd','',(mean*100).toFixed(2)+'%'));
      });
      section.append(make('p','selection-note','Mean influences of selected vertices'),list);
    }
    const modeLabel = make('label','edit-field','Weight tool'),mode = make('select'); mode.id = 'weight-operation';
    for (const [value,label] of [['select','Select vertices'],['add','Paint add'],['subtract','Paint subtract'],['smooth','Smooth']] as const) {
      const option = make('option','',label); option.value = value; mode.append(option);
    }
    mode.value = this.operation;
    mode.addEventListener('change',() => { this.operation = mode.value as typeof this.operation; this.options.onViewChange(false); });
    modeLabel.append(mode); section.append(modeLabel);
    const grid = make('div','edit-grid');
    for (const [id,label,value,min,max] of [
      ['weight-radius','Brush radius',this.radius,MIN_WEIGHT_BRUSH_RADIUS,MAX_WEIGHT_BRUSH_RADIUS],
      ['weight-strength','Strength (%)',this.strength*100,0,100],
    ] as const) {
      const wrapper = make('label','edit-field',label),input = make('input'); input.type = 'number'; input.id = id;
      input.min = String(min); input.max = String(max); input.step = '1'; input.value = String(value); input.disabled = !editable;
      input.addEventListener('change',() => {
        const next = Number(input.value);
        if (!input.value.trim() || !Number.isFinite(next) || next < min || next > max) {
          input.setAttribute('aria-invalid','true'); this.options.onError(new Error(`${label} must be between ${min} and ${max}`)); return;
        }
        input.removeAttribute('aria-invalid');
        if (id === 'weight-radius') this.radius = next; else this.strength = next/100;
        this.options.onViewChange(false);
      });
      wrapper.append(input); grid.append(wrapper);
    }
    section.append(grid,make('p','selection-note',model.mode === 'pose' ? 'Pose inspection only. Switch to Setup to correct weights.'
      : !editable ? 'Choose a bone and show/unlock unclipped artwork before correcting weights.'
        : 'Click vertices; Shift / Ctrl / Cmd adds or removes. Paint affects this mesh within the radius, not just selected vertices. Each swept stroke applies strength once; Escape cancels.'));
    section.append(make('p','selection-note','Other influences scale proportionally; edits retain at most four normalized weights. Smoothing averages neighboring vertices on the same contour. Removing the last influence falls back to another bone when available.'));
    return section;
  }
}
