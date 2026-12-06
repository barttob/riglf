import { animationDefaults } from '../animation/authoring.ts';
import type { KeyReference } from '../animation/authoring.ts';
import { sampleTrack } from '../animation/clips.ts';
import type { AnimationClip, ArtworkValues, Easing, Keyframe, Track } from '../animation/clips.ts';
import { captureTransformKeys, stageArtworkKeys, stageBoneKeys } from '../animation/stage-authoring.ts';
import type { Affine } from '../math/affine.ts';
import type { BoneEdit, RigSelection } from '../rig/authoring.ts';
import type { ProjectTimeline } from '../project/types.ts';
import type { ArtworkDocument } from './document.ts';

export interface TimelineControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly onAnimate: () => void;
  readonly onCommand: (label: string, command: (doc: ArtworkDocument) => boolean) => void;
  readonly onPreview: () => void;
  readonly onError: (error: unknown) => void;
  readonly prepare: () => boolean;
  readonly onGestureState: (active: boolean) => void;
  readonly onCommit: () => void;
  /** Clicking an object row in the timeline selects that bone or artwork. */
  readonly onSelectTarget?: (target: { readonly target: 'bone' | 'artwork'; readonly id: string }) => void;
}

type Target = { readonly target: 'bone' | 'artwork'; readonly id: string };
type Property = keyof ArtworkValues;
interface SelectedKey { readonly track: Track; readonly key: Keyframe; readonly ref: KeyReference }

function element<T extends HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error('Missing workspace element: ' + id);
  return result as T;
}
function number(value: number): string { return String(Number(value.toFixed(6))); }
function identity(track: Track, time: number): string { return JSON.stringify([track.target, track.id, track.property, time]); }
function displayValue(property: Property, value: number): number { return property === 'rotation' ? value * 180 / Math.PI : value; }
function authoredValue(property: Property, value: number): number { return property === 'rotation' ? value * Math.PI / 180 : value; }

/** Timeline settings and previews are view state; all authored edits use shared document history. */
export class TimelineControls {
  private readonly options: TimelineControlsOptions;
  private readonly abort = new AbortController();
  private readonly panel = element('timeline-panel');
  private readonly animate = element<HTMLButtonElement>('mode-animate');
  private readonly clips = element<HTMLSelectElement>('timeline-clip');
  private readonly name = element<HTMLInputElement>('timeline-clip-name');
  private readonly duration = element<HTMLInputElement>('timeline-duration');
  private readonly eventName = element<HTMLInputElement>('timeline-event-name');
  private readonly eventList = element<HTMLSelectElement>('timeline-event-list');
  private readonly removeEvent = element<HTMLButtonElement>('timeline-event-remove');
  private eventClip: AnimationClip | null = null;
  private readonly fpsInput = element<HTMLInputElement>('timeline-fps');
  private readonly frame = element<HTMLInputElement>('timeline-frame');
  private readonly seconds = element<HTMLInputElement>('timeline-seconds');
  private readonly time = element<HTMLOutputElement>('timeline-time');
  private readonly play = element<HTMLButtonElement>('timeline-play');
  private readonly loop = element<HTMLInputElement>('timeline-loop');
  private readonly speedInput = element<HTMLInputElement>('timeline-speed');
  private readonly targetOutput = element<HTMLOutputElement>('timeline-target');
  private readonly property = element<HTMLSelectElement>('timeline-property');
  private readonly value = element<HTMLInputElement>('timeline-key-value');
  private readonly tracks = element('timeline-tracks');
  private readonly keyFrame = element<HTMLInputElement>('timeline-key-frame');
  private readonly keyTime = element<HTMLInputElement>('timeline-key-time');
  private readonly easing = element<HTMLSelectElement>('timeline-easing');
  private readonly cubic = ['x1', 'y1', 'x2', 'y2'].map(part => element<HTMLInputElement>('timeline-cubic-' + part));
  private document: ArtworkDocument | null = null;
  private clipId: string | null = null;
  private playhead = 0;
  private fps = 24;
  private speed = 1;
  private selected = new Set<string>();
  private valueContext = '';
  private targetContext = '';
  private clipContext: AnimationClip | null = null;
  private trackContext = '';
  private running = false;
  private request = 0;
  private originTime = 0;
  /** Apply sends a value only after the user edits the field; otherwise easing-only edits keep each key's value. */
  private valueEdited = false;
  private originSeconds = 0;
  private readonly autoKey = element<HTMLInputElement>('timeline-auto-key');
  private readonly snap = element<HTMLInputElement>('timeline-snap');
  private readonly zoom = element<HTMLInputElement>('timeline-zoom');
  private readonly ruler = element('timeline-time-ruler');
  private readonly curve = document.getElementById('timeline-curve') as unknown as SVGSVGElement;
  private pixelsPerSecond = 120;
  private readonly collapsed = new Set<string>();
  private graphVisible = false;
  private readonly graphToggle = element<HTMLButtonElement>('timeline-graph-toggle');
  private graphEdit: { pointer: number; x: number; y: number; clip: AnimationClip; trackIndex: number; time: number; value: number; handle: 0 | 1 | 2;
    scale: number; moved: boolean } | null = null;
  private marquee: { pointer: number; x: number; y: number; additive: boolean; base: Set<string>; box: HTMLDivElement } | null = null;
  private staged: AnimationClip | null = null;
  private stagedBase: AnimationClip | null = null;
  private stageEdit: { clip: AnimationClip; authored: AnimationClip; draft: AnimationClip | null; auto: boolean; ids: readonly string[] } | null = null;
  private pointerEdit: { pointer: number; x: number; clip: AnimationClip; keys: SelectedKey[]; duplicate: boolean; moved: boolean; valid: boolean; clickSelection: string | null; clickMembers: readonly string[] } | null = null;
  private scrubbing: number | null = null;
  private curveEdit: { pointer: number; index: number; values: string[]; easing: string; moved: boolean } | null = null;

  constructor(options: TimelineControlsOptions) {
    this.options = options;
    const { signal } = this.abort;
    const on = (id: string, action: () => void): void => {
      element(id).addEventListener('click', () => this.guard(action), { signal });
    };
    const change = (input: HTMLElement, action: () => void): void => {
      input.addEventListener('change', () => this.guard(action), { signal });
    };
    on('mode-animate', () => {
      if (!this.options.getDocument() || !this.prepare()) return;
      this.options.onAnimate();
      this.render();
    });
    on('timeline-create', () => this.createClip(this.name.value.trim(), true));
    on('timeline-rename', () => {
      const id = this.clipId, name = this.name.value;
      if (id) this.command('Rename animation clip', doc => doc.renameClip(id, name));
    });
    on('timeline-delete-clip', () => {
      const id = this.clipId;
      if (id) this.command('Delete animation clip', doc => doc.deleteClip(id));
    });
    change(this.clips, () => {
      if (!this.prepare()) { this.render(); return; }
      this.clipId = this.clips.value;
      this.playhead = 0;
      this.selected.clear();
      this.render();
      this.options.onPreview();
    });
    change(this.duration, () => {
      const id = this.clipId, duration = this.readNumber(this.duration, 0, true);
      if (id) this.command('Set animation duration', doc => doc.setClipDuration(id, duration));
    });
    on('timeline-event-add', () => {
      const id = this.clipId;
      if (!id) return;
      const event = { time: this.playhead, name: this.eventName.value };
      this.command('Add clip event', doc => doc.addClipEvent(id, event), () => { this.eventName.value = ''; });
    });
    change(this.eventList, () => {
      const event = this.eventList.value === '' ? undefined : this.clip()?.events?.[Number(this.eventList.value)];
      if (event) this.seek(event.time);
      this.removeEvent.disabled = !event;
    });
    on('timeline-event-remove', () => {
      const id = this.clipId, index = this.eventList.value;
      if (id && index !== '') this.command('Remove clip event', doc => doc.removeClipEvent(id, Number(index)));
    });
    change(this.fpsInput, () => {
      if (!this.prepare()) return;
      this.fps = this.readNumber(this.fpsInput, 0, true);
      this.fpsInput.value = number(this.fps);
      this.keyFrame.value = number(this.readNumber(this.keyTime, 0) * this.fps);
      this.render();
    });
    change(this.speedInput, () => {
      if (!this.prepare()) return;
      this.speed = this.readNumber(this.speedInput, 0, true);
      this.speedInput.value = number(this.speed);
    });
    change(this.loop, () => { this.prepare(); });
    change(this.frame, () => this.seek(this.readNumber(this.frame, 0) / this.fps));
    this.seconds.addEventListener('input', () => this.guard(() => this.seek(this.readNumber(this.seconds, 0))), { signal });
    on('timeline-play', () => this.togglePlayback());
    change(this.property, () => {
      if (!this.prepare()) return;
      this.selected.clear();
      this.valueContext = '';
      this.render();
    });
    change(this.keyFrame, () => {
      if (!this.prepare()) return;
      this.keyTime.value = String(this.readNumber(this.keyFrame, 0) / this.fps);
    });
    change(this.keyTime, () => {
      if (!this.prepare()) return;
      this.keyFrame.value = number(this.readNumber(this.keyTime, 0) * this.fps);
    });
    change(this.easing, () => this.renderEasing());
    on('timeline-insert-key', () => {
      const target = this.target(), id = this.clipId;
      if (!id || !target) return;
      const property = this.property.value as Property;
      const value = authoredValue(property, this.readNumber(this.value));
      const easing = this.readEasing(), time = this.playhead;
      this.command('Insert animation key', doc => doc.insertKey(id, target.target, target.id, property, time, value, easing));
    });
    on('timeline-move-keys', () => this.moveKeys(false));
    on('timeline-duplicate-keys', () => this.moveKeys(true));
    on('timeline-delete-keys', () => this.deleteKeys());
    this.value.addEventListener('input', () => { this.valueEdited = true; }, { signal });
    on('timeline-apply-keys', () => {
      const id = this.clipId, keys = this.selectedKeys();
      if (!id || !keys.length) return;
      const easing = this.readEasing();
      const property = keys[0]!.track.property;
      const change = this.valueEdited && keys.every(entry => entry.track.property === property)
        ? { value: authoredValue(property, this.readNumber(this.value)), easing } : { easing };
      this.command('Edit animation keys', doc => doc.updateKeys(id, keys.map(entry => entry.ref), change), () => { this.valueEdited = false; });
    });
    on('timeline-set-key', () => this.setStageKeys());
    change(this.zoom, () => {
      this.pixelsPerSecond = this.readNumber(this.zoom, 20, true);
      this.trackContext = '';
      this.renderTracks(this.clip());
      this.renderTransport();
    });
    change(this.autoKey, () => {
      this.autoKey.closest('label')!.classList.toggle('is-active', this.autoKey.checked);
      this.render();
    });
    this.tracks.addEventListener('pointerdown', event => this.guard(() => {
      const target = event.target as Element;
      const toggle = target.closest<HTMLElement>('[data-group-toggle]'), name = target.closest<HTMLElement>('[data-group-name]');
      if (toggle) { const group = toggle.dataset.groupToggle!; if (!this.collapsed.delete(group)) this.collapsed.add(group); this.render(); return; }
      if (name) {
        const [kind, ...rest] = name.dataset.groupName!.split('|');
        this.options.onSelectTarget?.({ target: kind as 'bone' | 'artwork', id: rest.join('|') }); return;
      }
      if (target.closest('[data-graph-key],[data-graph-handle]')) this.beginGraphEdit(event);
      else if (target.closest('[data-key],[data-summary]')) this.beginKeyDrag(event);
      else if (event.button === 0 && target.closest('.timeline-track-keys') && !target.closest('.timeline-graph-lane')) this.beginMarquee(event);
    }), { signal });
    this.tracks.addEventListener('pointermove', event => this.guard(() => {
      if (this.graphEdit) this.dragGraph(event); else if (this.marquee) this.dragMarquee(event); else this.dragKeys(event);
    }), { signal });
    this.tracks.addEventListener('pointerup', event => {
      if (this.graphEdit?.pointer === event.pointerId) this.guard(() => this.finishGraph(false));
      else if (this.marquee?.pointer === event.pointerId) this.finishMarquee(false);
      else if (this.pointerEdit?.pointer === event.pointerId) this.guard(() => this.finishKeyDrag(false));
    }, { signal });
    this.tracks.addEventListener('pointercancel', () => { this.finishGraph(true); this.finishMarquee(true); this.finishKeyDrag(true); }, { signal });
    this.tracks.addEventListener('lostpointercapture', () => { this.finishGraph(true); this.finishMarquee(true); this.finishKeyDrag(true); }, { signal });
    this.graphToggle.addEventListener('click', () => { this.graphVisible = !this.graphVisible; this.trackContext = ''; this.render(); }, { signal });
    // Ctrl / Cmd + wheel zooms time around the pointer; plain wheel keeps native scrolling.
    this.tracks.parentElement!.addEventListener('wheel', event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const scroller = this.tracks.parentElement!, ticks = this.ruler.querySelector('.timeline-ruler-ticks');
      if (!ticks) return;
      const at = (event.clientX - ticks.getBoundingClientRect().left) / this.pixelsPerSecond;
      const next = Math.max(21, Math.min(2000, this.pixelsPerSecond * Math.exp(-event.deltaY * 0.002)));
      scroller.scrollLeft += at * (next - this.pixelsPerSecond);
      this.pixelsPerSecond = next; this.zoom.value = String(Math.round(next));
      this.render();
    }, { signal, passive: false });
    this.ruler.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !this.clip()) return;
      this.scrubbing = event.pointerId;
      this.ruler.setPointerCapture(event.pointerId);
      this.guard(() => this.scrubRuler(event));
    }, { signal });
    this.ruler.addEventListener('pointermove', event => { if (this.scrubbing === event.pointerId) this.guard(() => this.scrubRuler(event)); }, { signal });
    const stopScrub = (): void => { this.scrubbing = null; };
    this.ruler.addEventListener('pointerup', stopScrub, { signal });
    this.ruler.addEventListener('pointercancel', stopScrub, { signal });
    this.curve.addEventListener('pointerdown', event => this.beginCurve(event), { signal });
    this.curve.addEventListener('pointermove', event => this.dragCurve(event), { signal });
    this.curve.addEventListener('pointerup', () => this.guard(() => this.finishCurve(false)), { signal });
    this.curve.addEventListener('pointercancel', () => this.finishCurve(true), { signal });
    this.curve.addEventListener('lostpointercapture', () => this.finishCurve(true), { signal });
    this.cubic.forEach(input => input.addEventListener('input', () => this.renderCurve(), { signal }));
    this.tracks.addEventListener('click', event => this.guard(() => this.selectKey(event)), { signal });
    // Timeline controls never invoke the workspace's artwork/bone shortcuts, except global undo/redo.
    this.panel.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(event.key.toLowerCase())) return;
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        this.finishKeyDrag(true); this.finishCurve(true); this.finishGraph(true); this.finishMarquee(true);
        this.staged = null; this.stagedBase = null;
        this.options.onPreview();
        return;
      }
      if (!(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLSelectElement)) {
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault();
          this.guard(() => this.deleteKeys());
        } else if (event.key === ' ' && event.target === this.panel) {
          event.preventDefault();
          this.guard(() => this.togglePlayback());
        }
      }
    }, { signal });
    this.panel.addEventListener('pointerdown', event => {
      if (event.target !== this.play) this.pause();
    }, { signal });
    this.panel.addEventListener('focusin', event => {
      if (event.target !== this.play) this.pause();
    }, { signal });
    this.panel.addEventListener('input', event => {
      if (event.target !== this.seconds) this.pause();
    }, { signal });
    for (const id of ['mode-setup', 'mode-pose']) element(id).addEventListener('click', () => this.pause(), { signal });
    window.addEventListener('blur', () => this.pause(), { signal });
    window.addEventListener('pagehide', () => this.pause(), { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.pause(); }, { signal });
    window.addEventListener('blur', () => { this.finishKeyDrag(true); this.finishCurve(true); }, { signal });
    this.render();
  }

  get preview(): { clipId: string; seconds: number; loop: boolean } | null {
    const doc = this.options.getDocument();
    if (!doc?.animating || doc !== this.document || !this.clip()) return null;
    // Scrubbed final frames remain inclusive; playback already wraps loop time.
    return { clipId: this.clipId!, seconds: this.playhead, loop: false };
  }
  get playing(): boolean { return this.running; }
  get previewClip(): AnimationClip | null { return this.staged; }

  discardStagePreview(): void {
    this.staged = null; this.stagedBase = null;
    this.render(); this.options.onPreview();
  }

  /** End view-only and authored previews before switching the owning artboard. */
  cancelInteractions(): void {
    this.pause();
    this.finishKeyDrag(true);
    this.finishCurve(true);
    const pointer = this.scrubbing;
    this.scrubbing = null;
    if (pointer !== null && this.ruler.hasPointerCapture(pointer)) this.ruler.releasePointerCapture(pointer);
    if (this.stageEdit) {
      this.options.getDocument()?.cancelGesture();
      this.stageEdit = null;
      this.options.onGestureState(false);
    }
    this.staged = null;
    this.stagedBase = null;
    this.render();
    this.options.onPreview();
  }

  artworkGesture(phase: 'start' | 'preview' | 'commit' | 'cancel', delta: Affine): boolean {
    return this.stageGesture(phase, null, clip => {
      const doc = this.options.getDocument()!;
      return stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, this.playhead, this.stageEdit!.ids, delta);
    });
  }

  boneGesture(phase: 'start' | 'preview' | 'commit' | 'cancel', selection: RigSelection, edit: BoneEdit): boolean {
    return this.stageGesture(phase, { target: 'bone', id: selection.id }, clip => {
      const doc = this.options.getDocument()!;
      return stageBoneKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, this.playhead, selection.id, edit);
    });
  }

  private stageGesture(phase: 'start' | 'preview' | 'commit' | 'cancel', target: Target | null, edit: (clip: AnimationClip) => AnimationClip): boolean {
    const doc = this.options.getDocument();
    if (!doc?.animating) return false;
    try {
      if (phase === 'start') {
        if (!this.prepare()) return false;
        // The first stage drag in Animate starts a clip instead of failing.
        if (!this.staged && !this.clip()) this.createClip('', false);
        const clip = this.staged ?? this.clip();
        if (!clip) throw new Error('Create a clip before manipulating animation on stage');
        const auto = this.autoKey.checked;
        this.stageEdit = { clip, authored: this.stagedBase ?? this.clip()!, draft: this.staged, auto, ids: [...doc.selection] };
        // Even manual staging holds an idle-blocking transaction; it never changes authored data.
        doc.beginClipGesture(clip.id, target ? 'Pose animation bone' : 'Transform animation artwork');
        if (auto) { this.staged = null; this.stagedBase = null; }
        this.options.onGestureState(true);
        return true;
      }
      const gesture = this.stageEdit;
      if (!gesture) return false;
      if (phase === 'cancel') {
        doc.cancelGesture();
        this.staged = gesture.draft;
        this.stagedBase = gesture.draft ? gesture.authored : null;
      } else {
        const clip = edit(gesture.clip);
        // Validate previews through the shared authoring boundary in both keying modes.
        doc.previewClip(clip);
        if (!gesture.auto) {
          doc.previewClip(gesture.authored);
          this.staged = clip === gesture.clip ? gesture.draft : clip;
          this.stagedBase = gesture.authored;
        }
        if (phase === 'preview') { this.options.onPreview(); return true; }
        if (gesture.auto) { doc.commitGesture(); this.staged = null; this.stagedBase = null; }
        else doc.cancelGesture();
      }
      this.stageEdit = null;
      this.options.onGestureState(false);
      this.render();
      this.options.onCommit();
      return true;
    } catch (error) {
      doc.cancelGesture();
      this.staged = this.stageEdit?.draft ?? null;
      this.stagedBase = this.stageEdit?.draft ? this.stageEdit.authored : null;
      this.stageEdit = null;
      this.options.onGestureState(false);
      this.options.onCommit();
      this.options.onError(error);
      return false;
    }
  }


  private setStageKeys(): void {
    const doc = this.options.getDocument(), original = this.clip(), target = this.target();
    if (!doc || !original || !target) return;
    let clip = this.staged;
    if (!clip) {
      const targets: Target[] = target.target === 'bone' ? [target] : doc.selection.map(id => ({ target: 'artwork', id }));
      clip = captureTransformKeys(doc.scene, doc.rig, original, this.playhead, targets);
    }
    const keyed = clip;
    this.command('Set animation keys', current => current.setClipKeys(keyed), () => { this.staged = null; this.stagedBase = null; });
  }

  projectState(): ProjectTimeline {
    return Object.freeze({
      clipId: this.clipId, seconds: this.playhead, fps: this.fps, speed: this.speed, loop: this.loop.checked,
    });
  }

  /** Restore view metadata without commands, preview callbacks, or a running playback clock. */
  restoreProjectState(state: ProjectTimeline): void {
    this.pause();
    // Let render observe a replacement document before installing its saved timeline context.
    this.render();
    this.clipId = state.clipId;
    this.playhead = state.seconds;
    this.fps = state.fps;
    this.speed = state.speed;
    this.loop.checked = state.loop;
    this.fpsInput.value = String(this.fps);
    this.speedInput.value = String(this.speed);
    this.selected.clear();
    this.valueContext = '';
    this.targetContext = '';
    this.clipContext = null;
    this.trackContext = '';
    this.value.value = '';
    this.valueEdited = false;
    this.value.title = '';
    this.keyTime.value = '0';
    this.keyFrame.value = '0';
    this.setEasing('linear');
    this.render();
  }

  render(): void {
    const doc = this.options.getDocument();
    if (doc !== this.document) {
      this.pause();
      this.document = doc;
      this.staged = null; this.stagedBase = null;
      this.clipId = null;
      this.playhead = 0;
      this.selected.clear();
      this.valueContext = '';
      this.clipContext = null;
    }
    if (!doc?.animating) this.pause();
    this.panel.hidden = !doc?.animating;
    this.animate.disabled = !doc;
    this.animate.setAttribute('aria-pressed', String(!!doc?.animating));
    if (!doc) return;
    if (!doc.clips.some(clip => clip.id === this.clipId)) {
      this.pause();
      this.clipId = doc.clips[0]?.id ?? null;
      this.playhead = 0;
      this.selected.clear();
    }
    const clip = this.clip();
    if (this.staged && (this.stagedBase !== clip || !doc.animating)) { this.staged = null; this.stagedBase = null; }
    if (clip !== this.clipContext) {
      this.pause();
      this.clipContext = clip;
      this.valueContext = '';
    }
    const target = this.target(), targetContext = JSON.stringify(target);
    if (targetContext !== this.targetContext) {
      this.targetContext = targetContext;
      this.selected.clear();
      this.valueContext = '';
    }
    this.playhead = Math.min(this.playhead, clip?.duration ?? 0);
    const validKeys = new Set(clip?.tracks.flatMap(track => track.keys.map(key => identity(track, key.time))) ?? []);
    for (const key of this.selected) if (!validKeys.has(key)) this.selected.delete(key);
    const clipOptions = doc.clips.map(item => {
      const option = document.createElement('option');
      option.value = item.id; option.textContent = item.name; return option;
    });
    this.clips.replaceChildren(...clipOptions);
    this.clips.value = this.clipId ?? '';
    this.clips.disabled = !clip;
    if (document.activeElement !== this.name) this.name.value = clip?.name ?? '';
    if (document.activeElement !== this.duration) this.duration.value = number(clip?.duration ?? 2);
    this.duration.disabled = !clip;
    this.play.disabled = !clip;
    this.frame.disabled = !clip;
    this.seconds.disabled = !clip;
    for (const id of ['timeline-rename', 'timeline-delete-clip']) element<HTMLButtonElement>(id).disabled = !clip;
    element('timeline-events').hidden = !clip;
    if (this.eventClip !== clip) {
      this.eventClip = clip;
      this.eventList.replaceChildren(new Option('Select an event', ''),
        ...(clip?.events ?? []).map((event, index) => new Option(`${number(event.time)} s · ${event.name}`, String(index))));
      this.eventList.disabled = !clip?.events?.length;
      this.removeEvent.disabled = true;
    }
    this.renderTransport();
    this.renderTracks(clip);
    this.targetOutput.textContent = target ? `${target.target === 'bone' ? 'Bone' : 'Artwork'} · ${(target.target === 'bone'
      ? doc.rig.bones.find(bone => bone.id === target.id)?.name : doc.nodes.get(target.id)?.name) ?? target.id}` : 'Select a bone or artwork';
    const opacity = this.property.querySelector<HTMLOptionElement>('option[value="opacity"]')!;
    opacity.disabled = target?.target !== 'artwork';
    if (opacity.disabled && this.property.value === 'opacity') this.property.value = 'x';
    this.property.disabled = !target;
    element<HTMLButtonElement>('timeline-insert-key').disabled = !clip || !target;
    element<HTMLButtonElement>('timeline-set-key').disabled = !clip || !target;
    const keys = this.selectedKeys();
    element('timeline-selected-count').textContent = keys.length ? `${keys.length} key${keys.length === 1 ? '' : 's'} selected` : 'No keys selected';
    for (const id of ['timeline-move-keys', 'timeline-duplicate-keys', 'timeline-delete-keys', 'timeline-apply-keys']) {
      element<HTMLButtonElement>(id).disabled = !keys.length;
    }
    const context = JSON.stringify([target, this.property.value, [...this.selected]]);
    if (context !== this.valueContext) {
      this.valueContext = context;
      this.valueEdited = false;
      const selected = keys[0];
      if (selected) {
        this.value.value = String(Number(displayValue(selected.track.property, selected.key.value).toFixed(4)));
        this.setEasing(selected.key.easing ?? 'linear');
        const earliest = Math.min(...keys.map(entry => entry.key.time));
        this.keyTime.value = String(earliest);
        this.keyFrame.value = number(earliest * this.fps);
      } else if (target) {
        try {
          const defaults = animationDefaults(doc.scene, doc.rig);
          const values = target.target === 'bone' ? defaults.bones[target.id] : defaults.artwork[target.id];
          const property = this.property.value as Property;
          const value = values && property in values ? (values as ArtworkValues)[property] : 0;
          this.value.value = String(Number(displayValue(property, value).toFixed(4)));
        } catch (error) {
          this.value.value = '';
          this.value.title = error instanceof Error ? error.message : String(error);
        }
      }
    }
    const scrubbed = keys[0]?.track.property ?? this.property.value;
    this.value.dataset.scrubStep = scrubbed === 'scaleX' || scrubbed === 'scaleY' || scrubbed === 'opacity' ? '0.01' : '1';
    this.value.disabled = (!target && !keys.length) || keys.some(entry => entry.track.property !== keys[0]?.track.property);
    this.renderEasing();
  }

  pause(): void {
    this.running = false;
    if (this.request) cancelAnimationFrame(this.request);
    this.request = 0;
    this.play.textContent = 'Play';
    this.play.setAttribute('aria-pressed', 'false');
  }

  destroy(): void { this.pause(); this.abort.abort(); }

  private clip(): AnimationClip | null {
    return this.options.getDocument()?.clips.find(clip => clip.id === this.clipId) ?? null;
  }
  private target(): Target | null {
    const doc = this.options.getDocument();
    if (doc?.rigSelection) return { target: 'bone', id: doc.rigSelection.id };
    const id = doc?.selection[0];
    return id ? { target: 'artwork', id } : null;
  }
  private createClip(requested: string, resetPlayhead: boolean): void {
    const doc = this.options.getDocument();
    if (!doc) return;
    let name = requested;
    if (!name) {
      let suffix = 1;
      while (doc.clips.some(clip => clip.name === 'Clip ' + suffix)) suffix++;
      name = 'Clip ' + suffix;
    }
    this.command('Create animation clip', current => current.createClip(name), () => {
      this.clipId = doc.clips.find(clip => clip.name === name)?.id ?? null;
      if (resetPlayhead) this.playhead = 0;
      this.selected.clear();
    });
  }
  private guard(action: () => void): void {
    try { action(); } catch (error) { this.pause(); this.options.onError(error); }
  }
  private prepare(): boolean { this.pause(); return this.options.prepare(); }
  private command(label: string, action: (doc: ArtworkDocument) => boolean, after?: () => void): void {
    if (!this.prepare() || !this.options.getDocument()?.animating) return;
    let changed = false;
    this.options.onCommand(label, doc => { changed = action(doc); return changed; });
    if (changed) after?.();
    this.render();
    if (changed) this.options.onPreview();
  }
  private readNumber(input: HTMLInputElement, minimum = -Infinity, exclusive = false): number {
    const value = input.valueAsNumber;
    const valid = Number.isFinite(value) && (exclusive ? value > minimum : value >= minimum);
    input.setAttribute('aria-invalid', String(!valid));
    if (!valid) throw new Error(`${input.closest('label')?.textContent?.trim() ?? 'Value'} must be finite${minimum === -Infinity ? '' : ` and ${exclusive ? 'greater than' : 'at least'} ${minimum}`}`);
    return value;
  }
  private readEasing(): Easing {
    if (this.easing.value !== 'cubic') return this.easing.value === 'stepped' ? 'stepped' : 'linear';
    const [x1, y1, x2, y2] = this.cubic.map(input => {
      const value = this.readNumber(input, 0);
      if (value > 1) { input.setAttribute('aria-invalid', 'true'); throw new Error('Cubic easing coordinates must be between 0 and 1'); }
      return value;
    });
    return { kind: 'cubic', x1: x1!, y1: y1!, x2: x2!, y2: y2! };
  }
  private setEasing(easing: Easing): void {
    this.easing.value = typeof easing === 'string' ? easing : 'cubic';
    if (typeof easing !== 'string') {
      const values = [easing.x1, easing.y1, easing.x2, easing.y2];
      this.cubic.forEach((input, index) => { input.value = number(values[index]!); });
    }
  }
  private renderEasing(): void {
    for (const input of this.cubic) {
      input.disabled = this.easing.value !== 'cubic';
      input.closest<HTMLElement>('label')!.hidden = this.easing.value !== 'cubic';
    }
    this.renderCurve();
  }
  private renderTransport(): void {
    const duration = this.clip()?.duration ?? 0;
    this.seconds.max = String(duration);
    this.seconds.value = String(this.playhead);
    this.frame.max = String(duration * this.fps);
    this.frame.value = number(this.playhead * this.fps);
    this.time.value = number(this.playhead) + ' s';
    element('timeline-stage-state').textContent = this.staged ? 'Unkeyed stage changes · Set key to keep; scrub / Escape to discard' : this.autoKey.checked ? 'Auto-key ON · stage gestures author keys' : 'Auto-key OFF · stage changes need Set key';
    for (const marker of this.panel.querySelectorAll<HTMLElement>('.timeline-playhead')) marker.style.left = `${this.playhead * this.pixelsPerSecond}px`;
    for (const line of this.panel.querySelectorAll('.timeline-graph-playhead')) {
      line.setAttribute('x1', String(this.playhead * this.pixelsPerSecond)); line.setAttribute('x2', String(this.playhead * this.pixelsPerSecond));
    }
  }
  private renderTracks(clip: AnimationClip | null): void {
    const names = this.options.getDocument();
    const context = JSON.stringify([clip, this.fps, this.pixelsPerSecond, [...this.selected], [...this.collapsed], this.graphVisible, this.property.value,
      names?.rig.bones.map(bone => bone.name), clip?.tracks.map(track => track.target === 'artwork' ? names?.nodes.get(track.id)?.name : '')]);
    if (context === this.trackContext) return;
    this.trackContext = context;
    const width = Math.max(1, (clip?.duration ?? 2) * this.pixelsPerSecond);
    this.ruler.style.width = `calc(var(--timeline-track-label-width) + ${width}px)`;
    const rulerLabel = document.createElement('span'); rulerLabel.className = 'timeline-track-name'; rulerLabel.textContent = 'Seconds / frames';
    const ticks = document.createElement('div'); ticks.className = 'timeline-ruler-ticks'; ticks.style.width = `${width}px`;
    const step = Math.max(1, Math.ceil(this.fps * 60 / this.pixelsPerSecond));
    const count = Math.floor((clip?.duration ?? 2) * this.fps);
    for (let frame = 0; frame <= count; frame += step) {
      const tick = document.createElement('span'); tick.className = 'timeline-tick'; tick.style.left = `${frame / this.fps * this.pixelsPerSecond}px`;
      tick.textContent = `${number(frame / this.fps)}s · ${frame}`; ticks.append(tick);
    }
    const marker = document.createElement('span'); marker.className = 'timeline-playhead'; marker.style.left = `${this.playhead * this.pixelsPerSecond}px`; ticks.append(marker);
    this.ruler.replaceChildren(rulerLabel, ticks);
    const doc = this.options.getDocument();
    const label = (target: Track['target'], id: string): string => (target === 'bone'
      ? doc?.rig.bones.find(bone => bone.id === id)?.name : doc?.nodes.get(id)?.name) ?? id;
    const channel: Record<string, string> = { x: 'X', y: 'Y', rotation: 'Rotation °', scaleX: 'Scale X', scaleY: 'Scale Y', opacity: 'Opacity' };
    const groups = new Map<string, { target: Track['target']; id: string; tracks: { track: Track; index: number }[] }>();
    clip?.tracks.forEach((track, index) => {
      const key = `${track.target}|${track.id}`;
      if (!groups.has(key)) groups.set(key, { target: track.target, id: track.id, tracks: [] });
      groups.get(key)!.tracks.push({ track, index });
    });
    const keyLane = (): HTMLDivElement => {
      const keys = document.createElement('div'); keys.className = 'timeline-track-keys'; keys.style.width = `${width}px`;
      const playhead = document.createElement('span'); playhead.className = 'timeline-playhead'; playhead.style.left = `${this.playhead * this.pixelsPerSecond}px`; keys.append(playhead);
      return keys;
    };
    const rows: HTMLElement[] = [];
    for (const [groupKey, group] of groups) {
      const name = label(group.target, group.id), expanded = !this.collapsed.has(groupKey);
      const header = document.createElement('div'); header.className = 'timeline-track timeline-group'; header.dataset.group = groupKey;
      const title = document.createElement('span'); title.className = 'timeline-track-name timeline-group-label';
      const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'timeline-group-toggle';
      toggle.dataset.groupToggle = groupKey; toggle.textContent = expanded ? '▾' : '▸';
      toggle.setAttribute('aria-expanded', String(expanded)); toggle.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${name}`);
      const select = document.createElement('button'); select.type = 'button'; select.className = 'timeline-group-name';
      select.dataset.groupName = groupKey; select.textContent = name; select.title = `Select ${group.target === 'bone' ? 'bone' : 'artwork'} ${name}`;
      title.append(toggle, select);
      const summary = keyLane();
      // One diamond per time on the object row moves every channel keyed at that time.
      for (const time of [...new Set(group.tracks.flatMap(entry => entry.track.keys.map(key => key.time)))].sort((a, b) => a - b)) {
        const keysAt = group.tracks.filter(entry => entry.track.keys.some(key => key.time === time)).map(entry => identity(entry.track, time));
        const diamond = document.createElement('button'); diamond.type = 'button'; diamond.className = 'timeline-summary';
        diamond.dataset.summary = groupKey; diamond.dataset.summaryTime = String(time); diamond.textContent = '◆';
        diamond.style.left = `${time * this.pixelsPerSecond}px`;
        diamond.title = `${name}, frame ${number(time * this.fps)}, ${keysAt.length} channel${keysAt.length === 1 ? '' : 's'}`;
        diamond.setAttribute('aria-label', diamond.title);
        diamond.setAttribute('aria-pressed', String(keysAt.every(key => this.selected.has(key))));
        summary.append(diamond);
      }
      header.append(title, summary); rows.push(header);
      if (!expanded) continue;
      for (const { track, index: trackIndex } of group.tracks) {
        const row = document.createElement('div'); row.className = 'timeline-track timeline-channel';
        const labelElement = document.createElement('span'); labelElement.className = 'timeline-track-name timeline-channel-name';
        labelElement.textContent = channel[track.property] ?? track.property;
        const full = `${name} · ${labelElement.textContent}`; labelElement.title = full;
        const keys = keyLane(); keys.setAttribute('role', 'group'); keys.setAttribute('aria-label', full);
        track.keys.forEach((key, keyIndex) => {
          const next = track.keys[keyIndex + 1];
          if (next) {
            const segment = document.createElement('span');
            const easing = key.easing ?? 'linear';
            segment.className = `timeline-segment is-${typeof easing === 'string' ? easing : 'cubic'}`;
            segment.style.left = `${key.time * this.pixelsPerSecond}px`; segment.style.width = `${(next.time - key.time) * this.pixelsPerSecond}px`;
            keys.append(segment);
          }
        });
        for (const key of track.keys) {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'timeline-key';
          button.dataset.key = identity(track, key.time);
          button.dataset.trackIndex = String(trackIndex);
          button.dataset.keyTime = String(key.time);
          button.textContent = '◆';
          button.style.left = `${key.time * this.pixelsPerSecond}px`;
          button.title = `${full}, frame ${number(key.time * this.fps)}, ${number(key.time)} s, value ${number(displayValue(track.property, key.value))}`;
          button.setAttribute('aria-label', button.title);
          button.setAttribute('aria-pressed', String(this.selected.has(button.dataset.key)));
          keys.append(button);
        }
        row.append(labelElement, keys); rows.push(row);
      }
    }
    if (!rows.length) {
      const empty = document.createElement('p'); empty.className = 'timeline-note';
      empty.textContent = clip ? 'No keys yet. Drag a bone or artwork on the canvas (Auto-key), or use Set key.' : 'Create a clip, or drag on the canvas to start one.';
      this.tracks.replaceChildren(empty);
    } else this.tracks.replaceChildren(...rows);
    this.renderGraph(clip);
  }
  /** Value-over-time curves for the selected keys' channels (or the chosen channel of the target),
   * drawn with the playback interpolator; keys and cubic handles are draggable. */
  private renderGraph(clip: AnimationClip | null): void {
    this.graphToggle.setAttribute('aria-pressed', String(this.graphVisible));
    this.tracks.parentElement!.classList.toggle('has-graph', this.graphVisible);
    if (!this.graphVisible || !clip) return;
    const selectedTracks = new Set(this.selectedKeys().map(entry => entry.ref.track));
    const target = this.target();
    if (!selectedTracks.size && target) clip.tracks.forEach((track, index) => {
      if (track.target === target.target && track.id === target.id && track.property === this.property.value) selectedTracks.add(index);
    });
    const shown = [...selectedTracks].map(index => ({ index, track: clip.tracks[index]! }));
    const width = Math.max(1, clip.duration * this.pixelsPerSecond), height = 180, pad = 14;
    const row = document.createElement('div'); row.className = 'timeline-track timeline-graph-row';
    const legend = document.createElement('span'); legend.className = 'timeline-track-name timeline-graph-legend';
    const lane = document.createElement('div'); lane.className = 'timeline-track-keys timeline-graph-lane'; lane.style.width = `${width}px`;
    row.append(legend, lane); this.tracks.append(row);
    if (!shown.length) { legend.textContent = 'Graph · select keys or a keyed channel'; return; }
    const values = shown.flatMap(({ track }) => track.keys.map(key => displayValue(track.property, key.value)));
    let min = Math.min(...values), max = Math.max(...values);
    if (max - min < 1e-9) { min -= 1; max += 1; }
    const span = max - min;
    const x = (time: number): number => time * this.pixelsPerSecond;
    const y = (value: number): number => pad + (max - value) / span * (height - 2 * pad);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', String(width)); svg.setAttribute('height', String(height)); svg.setAttribute('class', 'timeline-graph');
    svg.dataset.graphScale = String(span / (height - 2 * pad));
    const make = <K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string>): SVGElementTagNameMap[K] => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
      return node;
    };
    for (const value of [min, (min + max) / 2, max]) {
      svg.append(make('line', { x1: '0', x2: String(width), y1: String(y(value)), y2: String(y(value)), class: 'timeline-graph-grid' }));
      const text = make('text', { x: '2', y: String(y(value) - 2), class: 'timeline-graph-value' }); text.textContent = number(Number(value.toFixed(2))); svg.append(text);
    }
    svg.append(make('line', { x1: String(x(this.playhead)), x2: String(x(this.playhead)), y1: '0', y2: String(height), class: 'timeline-graph-playhead' }));
    const channel: Record<string, string> = { x: 'X', y: 'Y', rotation: 'Rot°', scaleX: 'Scale X', scaleY: 'Scale Y', opacity: 'Opacity' };
    legend.replaceChildren(...shown.map(({ track }, order) => {
      const item = document.createElement('span'); item.className = `timeline-graph-key-${order % 5}`;
      item.textContent = channel[track.property] ?? track.property; return item;
    }));
    shown.forEach(({ index, track }, order) => {
      let d = '';
      for (let px = 0; px <= width; px += 2) {
        const time = Math.min(clip.duration, px / this.pixelsPerSecond);
        d += `${px ? 'L' : 'M'}${px} ${y(displayValue(track.property, sampleTrack(track.keys, time)))}`;
      }
      svg.append(make('path', { d, class: `timeline-graph-curve timeline-graph-key-${order % 5}` }));
      track.keys.forEach((key, keyIndex) => {
        const id = identity(track, key.time), next = track.keys[keyIndex + 1];
        const selected = this.selected.has(id);
        if (selected && next && typeof key.easing === 'object') {
          const dt = next.time - key.time, v0 = displayValue(track.property, key.value), dv = displayValue(track.property, next.value) - v0;
          const handles = [[key.time, v0, key.easing.x1, key.easing.y1], [next.time, v0 + dv, key.easing.x2, key.easing.y2]] as const;
          handles.forEach(([anchorTime, anchorValue, hx, hy], which) => {
            const hxTime = key.time + hx * dt, hyValue = v0 + hy * dv;
            svg.append(make('line', { x1: String(x(anchorTime)), y1: String(y(anchorValue)), x2: String(x(hxTime)), y2: String(y(hyValue)), class: 'timeline-graph-handle-line' }));
            const handle = make('circle', { cx: String(x(hxTime)), cy: String(y(hyValue)), r: '5', class: 'timeline-graph-handle' });
            handle.dataset.graphHandle = String(which + 1); handle.dataset.trackIndex = String(index); handle.dataset.keyTime = String(key.time);
            svg.append(handle);
          });
        }
        const point = make('circle', { cx: String(x(key.time)), cy: String(y(displayValue(track.property, key.value))), r: selected ? '6' : '4.5',
          class: `timeline-graph-point timeline-graph-key-${order % 5}${selected ? ' is-selected' : ''}` });
        point.dataset.graphKey = id; point.dataset.trackIndex = String(index); point.dataset.keyTime = String(key.time);
        svg.append(point);
      });
    });
    lane.append(svg);
  }

  private beginGraphEdit(event: PointerEvent): void {
    const element = (event.target as Element).closest<SVGElement>('[data-graph-key],[data-graph-handle]');
    const clip = this.clip(), svg = (event.target as Element).closest<SVGSVGElement>('svg.timeline-graph');
    if (event.button !== 0 || !element || !clip || !svg || !this.prepare()) return;
    const trackIndex = Number(element.dataset.trackIndex), time = Number(element.dataset.keyTime), track = clip.tracks[trackIndex];
    const key = track?.keys.find(candidate => candidate.time === time);
    if (!track || !key) return;
    const handle = element.dataset.graphHandle ? Number(element.dataset.graphHandle) as 1 | 2 : 0;
    if (!handle) {
      const id = identity(track, time);
      if (event.shiftKey || event.ctrlKey || event.metaKey) { if (this.selected.has(id)) this.selected.delete(id); else this.selected.add(id); }
      else if (!this.selected.has(id)) this.selected = new Set([id]);
    }
    this.graphEdit = { pointer: event.pointerId, x: event.clientX, y: event.clientY, clip, trackIndex, time, value: displayValue(track.property, key.value), handle,
      scale: Number(svg.dataset.graphScale), moved: false };
    this.options.getDocument()!.beginClipGesture(this.clipId!, handle ? 'Edit animation easing' : 'Edit animation key');
    this.options.onGestureState(true);
    this.tracks.setPointerCapture(event.pointerId);
    event.preventDefault(); event.stopPropagation();
    this.trackContext = ''; this.renderTracks(clip);
  }

  private dragGraph(event: PointerEvent): void {
    const edit = this.graphEdit;
    if (!edit || edit.pointer !== event.pointerId) return;
    if (!edit.moved && Math.hypot(event.clientX - edit.x, event.clientY - edit.y) < 3) return;
    const track = edit.clip.tracks[edit.trackIndex]!, keyIndex = track.keys.findIndex(key => key.time === edit.time), key = track.keys[keyIndex]!;
    let keys: Keyframe[];
    if (edit.handle) {
      const next = track.keys[keyIndex + 1];
      if (!next || typeof key.easing !== 'object') return;
      const dt = next.time - key.time, v0 = displayValue(track.property, key.value), dv = displayValue(track.property, next.value) - v0;
      const ticks = this.ruler.querySelector('.timeline-ruler-ticks')!.getBoundingClientRect();
      const time = (event.clientX - ticks.left) / this.pixelsPerSecond;
      const anchorY = edit.handle === 1 ? key.easing.y1 : key.easing.y2;
      const startValue = v0 + anchorY * dv - (event.clientY - edit.y) * edit.scale;
      const hx = Math.max(0, Math.min(1, (time - key.time) / dt));
      const hy = Math.abs(dv) < 1e-12 ? anchorY : Math.max(0, Math.min(1, (startValue - v0) / dv));
      const easing = edit.handle === 1 ? { ...key.easing, x1: hx, y1: hy } : { ...key.easing, x2: hx, y2: hy };
      keys = track.keys.map((candidate, index) => index === keyIndex ? { ...candidate, easing } : candidate);
    } else {
      const time = Math.max(0, Math.min(edit.clip.duration, this.snapped(edit.time + (event.clientX - edit.x) / this.pixelsPerSecond)));
      const value = authoredValue(track.property, edit.value - (event.clientY - edit.y) * edit.scale);
      // Keys may not pass through another key of the same channel.
      if (track.keys.some((candidate, index) => index !== keyIndex && candidate.time === time)) return;
      keys = track.keys.map((candidate, index) => index === keyIndex ? { ...candidate, time, value } : candidate).sort((a, b) => a.time - b.time);
    }
    const clip = { ...edit.clip, tracks: edit.clip.tracks.map((candidate, index) => index === edit.trackIndex ? { ...candidate, keys } as Track : candidate) };
    try {
      this.options.getDocument()!.previewClip(clip);
      edit.moved = true;
      if (!edit.handle) {
        const moved = keys.find(candidate => !track.keys.includes(candidate))!;
        this.selected = new Set([identity(track, moved.time)]);
      }
      this.trackContext = ''; this.renderTracks(clip); this.options.onPreview();
    } catch (error) { this.options.onError(error); }
  }

  private finishGraph(cancel: boolean): void {
    const edit = this.graphEdit;
    if (!edit) return;
    this.graphEdit = null;
    const doc = this.options.getDocument()!;
    try { if (cancel || !edit.moved) doc.cancelGesture(); else doc.commitGesture(); }
    catch (error) { doc.cancelGesture(); this.options.onError(error); }
    finally {
      if (this.tracks.hasPointerCapture(edit.pointer)) this.tracks.releasePointerCapture(edit.pointer);
      if (cancel) this.selected = new Set([identity(edit.clip.tracks[edit.trackIndex]!, edit.time)]);
      this.options.onGestureState(false); this.trackContext = ''; this.render(); this.options.onCommit();
    }
  }

  private beginMarquee(event: PointerEvent): void {
    if (!this.prepare() || !this.clip()) return;
    const box = document.createElement('div'); box.className = 'timeline-marquee';
    this.tracks.append(box);
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    this.marquee = { pointer: event.pointerId, x: event.clientX, y: event.clientY, additive, base: new Set(additive ? this.selected : []), box };
    this.tracks.setPointerCapture(event.pointerId);
    this.dragMarquee(event);
    event.preventDefault();
  }
  private dragMarquee(event: PointerEvent): void {
    const marquee = this.marquee;
    if (!marquee || event.pointerId !== marquee.pointer) return;
    const origin = this.tracks.getBoundingClientRect();
    const left = Math.min(marquee.x, event.clientX), top = Math.min(marquee.y, event.clientY);
    const right = Math.max(marquee.x, event.clientX), bottom = Math.max(marquee.y, event.clientY);
    Object.assign(marquee.box.style, { left: `${left - origin.left}px`, top: `${top - origin.top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
    const hits = new Set(marquee.base);
    for (const button of this.tracks.querySelectorAll<HTMLButtonElement>('[data-key]')) {
      const rect = button.getBoundingClientRect(), x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (x >= left && x <= right && y >= top && y <= bottom) hits.add(button.dataset.key!);
    }
    for (const button of this.tracks.querySelectorAll<HTMLButtonElement>('[data-key]')) button.setAttribute('aria-pressed', String(hits.has(button.dataset.key!)));
    this.marqueeHits = hits;
  }
  private marqueeHits = new Set<string>();
  private finishMarquee(cancel: boolean): void {
    const marquee = this.marquee;
    if (!marquee) return;
    this.marquee = null;
    marquee.box.remove();
    if (this.tracks.hasPointerCapture(marquee.pointer)) this.tracks.releasePointerCapture(marquee.pointer);
    if (!cancel) this.selected = this.marqueeHits;
    this.marqueeHits = new Set();
    this.trackContext = '';
    this.render();
  }
  private selectedKeys(): SelectedKey[] {
    const result: SelectedKey[] = [];
    this.clip()?.tracks.forEach((track, index) => {
      for (const key of track.keys) if (this.selected.has(identity(track, key.time))) result.push({ track, key, ref: { track: index, time: key.time } });
    });
    return result;
  }
  private selectKey(event: MouseEvent): void {
    if (event.detail > 0) return; // Pointer selection is handled at gesture start; clicks remain keyboard accessible.
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-key]');
    const key = button?.dataset.key;
    if (!key || !this.prepare()) return;
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      if (this.selected.has(key)) this.selected.delete(key); else this.selected.add(key);
    } else { this.selected.clear(); this.selected.add(key); }
    const selected = this.selectedKeys().find(entry => identity(entry.track, entry.key.time) === key);
    if (selected) this.property.value = selected.track.property;
    this.render();
  }
  /** Right-click selection: a key (or object summary diamond) joins nothing, it replaces the selection unless it is
   * already selected, matching a plain click. Returns false when the target is not a key. */
  selectKeyTarget(target: Element): boolean {
    const summary = target.closest<HTMLButtonElement>('[data-summary]');
    const button = summary ?? target.closest<HTMLButtonElement>('[data-key]');
    const clip = this.clip();
    if (!button || !this.tracks.contains(button) || !clip || !this.prepare()) return false;
    const time = Number(summary ? summary.dataset.summaryTime : button.dataset.keyTime);
    const members = summary ? clip.tracks.filter(track => `${track.target}|${track.id}` === summary.dataset.summary && track.keys.some(key => key.time === time))
      .map(track => identity(track, time)) : [button.dataset.key!];
    if (!members.every(key => this.selected.has(key))) this.selected = new Set(members);
    const track = summary ? undefined : clip.tracks[Number(button.dataset.trackIndex)];
    if (track) this.property.value = track.property;
    this.render();
    return true;
  }
  private snapped(seconds: number): number { return this.snap.checked ? Math.round(seconds * this.fps) / this.fps : seconds; }

  private scrubRuler(event: PointerEvent): void {
    const ticks = this.ruler.querySelector('.timeline-ruler-ticks')!;
    this.seek(this.snapped(Math.max(0, (event.clientX - ticks.getBoundingClientRect().left) / this.pixelsPerSecond)));
  }

  private beginKeyDrag(event: PointerEvent): void {
    const summary = (event.target as Element).closest<HTMLButtonElement>('[data-summary]');
    const button = summary ?? (event.target as Element).closest<HTMLButtonElement>('[data-key]');
    if (event.button !== 0 || !button || !this.prepare() || !this.clip()) return;
    const time = Number(summary ? summary.dataset.summaryTime : button.dataset.keyTime);
    // A summary diamond stands for every channel of its object keyed at that time.
    const members = summary ? this.clip()!.tracks.filter(track => `${track.target}|${track.id}` === summary.dataset.summary && track.keys.some(key => key.time === time))
      .map(track => identity(track, time)) : [button.dataset.key!];
    const identityKey = members[0]!;
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      const all = members.every(key => this.selected.has(key));
      for (const key of members) if (all) this.selected.delete(key); else this.selected.add(key);
    } else if (!members.every(key => this.selected.has(key))) { this.selected = new Set(members); }
    const track = summary ? undefined : this.clip()!.tracks[Number(button.dataset.trackIndex)];
    if (track) this.property.value = track.property;
    this.render();
    const keys = this.selectedKeys();
    if (!keys.length) return;
    this.pointerEdit = { pointer: event.pointerId, x: event.clientX, clip: this.clip()!, keys, duplicate: event.altKey, moved: false, valid: true,
      clickSelection: event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ? null : identityKey, clickMembers: members };
    this.options.getDocument()!.beginClipGesture(this.clipId!, event.altKey ? 'Duplicate animation keys' : 'Move animation keys');
    this.options.onGestureState(true);
    this.panel.focus({ preventScroll: true });
    this.tracks.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  private dragKeys(event: PointerEvent): void {
    const gesture = this.pointerEdit;
    if (!gesture || event.pointerId !== gesture.pointer || Math.abs(event.clientX - gesture.x) < 3 && !gesture.moved) return;
    const first = Math.min(...gesture.keys.map(key => key.key.time));
    const last = Math.max(...gesture.keys.map(key => key.key.time));
    const time = Math.max(0, Math.min(gesture.clip.duration - (last - first), this.snapped(first + (event.clientX - gesture.x) / this.pixelsPerSecond)));
    if (gesture.duplicate && time === first) { gesture.valid = false; return; }
    const offset = time - first;
    const refs = new Set(gesture.keys.map(key => identity(key.track, key.key.time)));
    const clip = { ...gesture.clip, tracks: gesture.clip.tracks.map(track => ({ ...track, keys: track.keys.flatMap(key => {
      if (!refs.has(identity(track, key.time))) return [key];
      const moved = { ...key, time: key.time + offset };
      return gesture.duplicate ? [key, moved] : [moved];
    }).sort((a, b) => a.time - b.time) })) };
    try {
      this.options.getDocument()!.previewClip(clip);
      gesture.moved = true; gesture.valid = true;
      this.selected = new Set(gesture.keys.map(key => identity(key.track, key.key.time + offset)));
      this.renderTracks(clip); this.options.onPreview();
    } catch (error) { gesture.valid = false; this.options.onError(error); }
  }

  private finishKeyDrag(cancel: boolean): void {
    const gesture = this.pointerEdit;
    if (!gesture) return;
    this.pointerEdit = null;
    const doc = this.options.getDocument()!;
    try {
      if (cancel || !gesture.moved || !gesture.valid) {
        doc.cancelGesture();
        this.selected = new Set(gesture.keys.map(key => identity(key.track, key.key.time)));
        if (!cancel && !gesture.moved && gesture.clickSelection) this.selected = new Set(gesture.clickMembers);
      } else doc.commitGesture();
    } catch (error) { doc.cancelGesture(); this.options.onError(error); }
    finally {
      if (this.tracks.hasPointerCapture(gesture.pointer)) this.tracks.releasePointerCapture(gesture.pointer);
      this.options.onGestureState(false); this.render(); this.options.onCommit();
    }
  }

  private renderCurve(): void {
    const values = this.cubic.map(input => Number(input.value));
    if (values.some(value => !Number.isFinite(value))) return;
    const [x1, y1, x2, y2] = values as [number, number, number, number];
    const point = (x: number, y: number): string => `${20 + x * 160},${180 - y * 160}`;
    this.curve.querySelector('#timeline-curve-path')!.setAttribute('d', this.easing.value === 'stepped' ? 'M20 180H180V20' : this.easing.value === 'linear' ? 'M20 180L180 20' : `M20 180C${point(x1,y1)} ${point(x2,y2)} 180 20`);
    this.curve.querySelector('#timeline-curve-guides')!.setAttribute('d', `M20 180L${point(x1,y1)}M180 20L${point(x2,y2)}`);
    this.curve.querySelectorAll<SVGCircleElement>('[data-curve-handle]').forEach((handle, index) => {
      handle.setAttribute('cx', String(20 + values[index * 2]! * 160)); handle.setAttribute('cy', String(180 - values[index * 2 + 1]! * 160));
    });
  }

  private beginCurve(event: PointerEvent): void {
    const handle = (event.target as Element).closest('[data-curve-handle]');
    if (!handle || event.button !== 0 || !this.prepare()) return;
    this.curveEdit = { pointer: event.pointerId, index: Number(handle.getAttribute('data-curve-handle')), values: this.cubic.map(input => input.value), easing: this.easing.value, moved: false };
    this.easing.value = 'cubic'; this.renderEasing();
    this.curve.setPointerCapture(event.pointerId); event.preventDefault();
  }

  private dragCurve(event: PointerEvent): void {
    const gesture = this.curveEdit;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const matrix = this.curve.getScreenCTM();
    if (!matrix) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    this.cubic[gesture.index * 2]!.value = number(Math.max(0, Math.min(1, (point.x - 20) / 160)));
    this.cubic[gesture.index * 2 + 1]!.value = number(Math.max(0, Math.min(1, (180 - point.y) / 160)));
    gesture.moved = true; this.renderCurve();
  }

  private finishCurve(cancel: boolean): void {
    const gesture = this.curveEdit;
    if (!gesture) return;
    this.curveEdit = null;
    if (this.curve.hasPointerCapture(gesture.pointer)) this.curve.releasePointerCapture(gesture.pointer);
    if (cancel || !gesture.moved) {
      this.cubic.forEach((input, index) => { input.value = gesture.values[index]!; });
      this.easing.value = gesture.easing; this.renderEasing(); return;
    }
    const keys = this.selectedKeys(), id = this.clipId, easing = this.readEasing();
    if (id && keys.length) this.command('Edit animation easing', doc => doc.updateKeys(id, keys.map(key => key.ref), { easing }));
  }

  private moveKeys(duplicate: boolean): void {
    const id = this.clipId, keys = this.selectedKeys();
    if (!id || !keys.length) return;
    const time = this.readNumber(this.keyTime, 0), delta = time - Math.min(...keys.map(entry => entry.key.time));
    const destination = keys.map(entry => identity(entry.track, entry.key.time + delta));
    this.command(duplicate ? 'Duplicate animation keys' : 'Move animation keys', doc => doc.updateKeys(id, keys.map(entry => entry.ref), { time }, duplicate), () => {
      this.selected = new Set(destination);
      this.valueContext = '';
    });
  }
  private deleteKeys(): void {
    const id = this.clipId, keys = this.selectedKeys();
    if (!id || !keys.length) return;
    this.command('Delete animation keys', doc => doc.deleteKeys(id, keys.map(entry => entry.ref)), () => this.selected.clear());
  }
  private seek(seconds: number): void {
    if (!this.prepare()) { this.renderTransport(); return; }
    this.staged = null; this.stagedBase = null;
    this.playhead = Math.min(this.clip()?.duration ?? 0, seconds);
    this.renderTransport();
    this.options.onPreview();
  }
  private togglePlayback(): void {
    if (this.running) { this.pause(); return; }
    if (!this.prepare()) return;
    const clip = this.clip(), doc = this.options.getDocument();
    if (!clip || !doc?.animating) return;
    this.staged = null; this.stagedBase = null;
    this.speed = this.readNumber(this.speedInput, 0, true);
    if (this.playhead >= clip.duration) this.playhead = 0;
    this.originTime = performance.now();
    this.originSeconds = this.playhead;
    this.running = true;
    this.play.textContent = 'Pause';
    this.play.setAttribute('aria-pressed', 'true');
    const tick = (now: number): void => {
      if (!this.running) return;
      if (this.options.getDocument() !== doc || !doc.animating || this.clip() !== clip || document.hidden) { this.pause(); return; }
      const absolute = this.originSeconds + (now - this.originTime) / 1000 * this.speed;
      this.playhead = this.loop.checked ? absolute % clip.duration : Math.min(clip.duration, absolute);
      this.renderTransport();
      this.options.onPreview();
      if (!this.loop.checked && absolute >= clip.duration) { this.pause(); return; }
      this.request = requestAnimationFrame(tick);
    };
    this.renderTransport();
    this.options.onPreview();
    this.request = requestAnimationFrame(tick);
  }
}
