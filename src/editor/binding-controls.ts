import type { ArtworkDocument } from './document.ts';

export interface BindingControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly onCommand: (label:string,command:(document:ArtworkDocument)=>boolean) => void;
}
function make<K extends keyof HTMLElementTagNameMap>(tag:K,className='',text?:string):HTMLElementTagNameMap[K] {
  const element = document.createElement(tag); element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** Explicit Setup commands; dropdowns are never inferred from untrusted SVG references. */
export class BindingControls {
  private readonly options: BindingControlsOptions;
  private lastBone: string | null = null;
  private document: ArtworkDocument | null = null;
  constructor(options:BindingControlsOptions) { this.options = options; }

  inspector():HTMLElement|null {
    const model = this.options.getDocument();
    if (model !== this.document) { this.document = model; this.lastBone = null; }
    if (!model || !model.selection.length) return null;
    const selected = new Set(model.selection);
    const roots = model.selection.filter(id => {
      let parent = model.parentId(id);
      while (parent) { if (selected.has(parent)) return false; parent = model.parentId(parent); }
      return true;
    });
    const direct = roots.map(id => model.bindings.get(id));
    const directCount = direct.filter(binding => binding !== undefined).length;
    const common = direct.length && direct.every(binding => binding !== undefined && binding.boneId === direct[0]?.boneId)
      ? direct[0]!.boneId : null;
    const editable = model.mode === 'setup' && model.canEditSelection();
    const container = make('section','inspector-section binding-section');
    container.append(make('h3','','Rigid attachment'));
    const status = make('p','selection-note'); status.id = 'binding-status';
    if (roots.length === 1) {
      const own = direct[0];
      if (own) status.textContent = 'Bound to '+model.rig.bones.find(bone => bone.id === own.boneId)!.name+'.';
      else {
        let parent = model.parentId(roots[0]!);
        while (parent && !model.bindings.has(parent)) parent = model.parentId(parent);
        const inherited = parent ? model.bindings.get(parent)! : null;
        status.textContent = inherited ? 'Follows '+model.nodes.get(parent!)!.name+' → '+model.rig.bones.find(bone => bone.id === inherited.boneId)!.name+'. Select the bound ancestor to detach it.' : 'Not bound to a bone.';
      }
    } else status.textContent = common ? roots.length+' selected roots bound to '+model.rig.bones.find(bone => bone.id === common)!.name+'.'
      : directCount+' direct attachments in '+roots.length+' selected roots. Inherited attachments remain on their ancestors.';
    container.append(status);
    const label = make('label','edit-field','Bone'),bone = make('select');
    bone.id = 'binding-bone'; bone.setAttribute('aria-label','Binding bone');
    const placeholder = make('option','',model.rig.bones.length ? 'Choose a bone' : 'Draw a skeleton first'); placeholder.value = ''; bone.append(placeholder);
    for (const definition of model.rig.bones) {
      const option = make('option','',definition.name); option.value = definition.id; bone.append(option);
    }
    const remembered = model.rig.bones.some(definition => definition.id === this.lastBone) ? this.lastBone : null;
    bone.value = common ?? remembered ?? '';
    bone.disabled = !editable || !model.rig.bones.length;
    label.append(bone); container.append(label);
    const actions = make('div','binding-actions');
    const bind = make('button','quiet-button','Bind rigidly'); bind.type = 'button'; bind.id = 'bind-rigid';
    const detach = make('button','quiet-button','Detach'); detach.type = 'button'; detach.id = 'unbind-rigid';
    detach.title = 'Detach direct bindings without moving Setup artwork';
    detach.disabled = !editable || directCount === 0;
    const update = () => {
      const unchanged = common !== null && common === bone.value;
      bind.disabled = !editable || !bone.value || unchanged;
      bind.title = unchanged ? 'Already bound to this bone; choose another to rebind' : 'Attach or change target without moving Setup artwork';
    };
    bone.addEventListener('change',() => { this.lastBone = bone.value || null; update(); });
    bind.addEventListener('click',() => {
      if (bind.disabled) return;
      this.lastBone = bone.value;
      this.options.onCommand('Rigid attachment updated.',document => document.bindRigid(bone.value));
    });
    detach.addEventListener('click',() => {
      if (!detach.disabled) this.options.onCommand('Artwork detached in place.',document => document.unbindRigid());
    });
    actions.append(bind,detach); container.append(actions); update();
    const hint = roots.includes(model.scene.root.id) ? 'Artboards define the canvas. Select artwork or a group to attach.'
      : model.mode === 'pose' ? 'Switch to Setup to bind, change bone, or detach.'
      : !editable ? 'Show and unlock the selection (including locked descendants) before binding.'
      : !model.rig.bones.length ? 'Draw bones in Setup, then choose a target bone here.'
      : 'The piece follows one bone without bending. Rest-skeleton edits automatically rebind in the same undo entry.';
    container.append(make('p','selection-note',hint));
    return container;
  }
}
