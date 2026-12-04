import { animationDefaults } from '../animation/authoring.ts';
import type { KeyReference } from '../animation/authoring.ts';
import type { AnimationClip, ArtworkValues, Easing, Keyframe, Track } from '../animation/clips.ts';
import type { ProjectTimeline } from '../project/types.ts';
import type { ArtworkDocument } from './document.ts';

export interface TimelineControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly onAnimate: () => void;
  readonly onCommand: (label: string, command: (doc: ArtworkDocument) => boolean) => void;
  readonly onPreview: () => void;
  readonly onError: (error: unknown) => void;
  readonly prepare: () => boolean;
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
    on('timeline-create', () => {
      const doc = this.options.getDocument();
      if (!doc) return;
      let name = this.name.value.trim();
      if (!name) {
        let suffix = 1;
        while (doc.clips.some(clip => clip.name === 'Clip ' + suffix)) suffix++;
        name = 'Clip ' + suffix;
      }
      this.command('Create animation clip', current => current.createClip(name), () => {
        this.clipId = doc.clips.find(clip => clip.name === name)?.id ?? null;
        this.playhead = 0;
        this.selected.clear();
      });
    });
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
    this.tracks.addEventListener('click', event => this.guard(() => this.selectKey(event)), { signal });
    // Timeline controls never invoke the workspace's artwork/bone shortcuts, except global undo/redo.
    this.panel.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(event.key.toLowerCase())) return;
      event.stopPropagation();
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
    this.render();
  }

  get preview(): { clipId: string; seconds: number; loop: boolean } | null {
    const doc = this.options.getDocument();
    if (!doc?.animating || doc !== this.document || !this.clip()) return null;
    // Scrubbed final frames remain inclusive; playback already wraps loop time.
    return { clipId: this.clipId!, seconds: this.playhead, loop: false };
  }
  get playing(): boolean { return this.running; }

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
    this.renderTransport();
    this.renderTracks(clip);
    this.targetOutput.textContent = target ? `${target.target}: ${target.id}` : 'Select a bone or artwork';
    const opacity = this.property.querySelector<HTMLOptionElement>('option[value="opacity"]')!;
    opacity.disabled = target?.target !== 'artwork';
    if (opacity.disabled && this.property.value === 'opacity') this.property.value = 'x';
    this.property.disabled = !target;
    element<HTMLButtonElement>('timeline-insert-key').disabled = !clip || !target;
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
        this.value.value = String(displayValue(selected.track.property, selected.key.value));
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
          this.value.value = String(displayValue(property, value));
        } catch (error) {
          this.value.value = '';
          this.value.title = error instanceof Error ? error.message : String(error);
        }
      }
    }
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
  }
  private renderTransport(): void {
    const duration = this.clip()?.duration ?? 0;
    this.seconds.max = String(duration);
    this.seconds.value = String(this.playhead);
    this.frame.max = String(duration * this.fps);
    this.frame.value = number(this.playhead * this.fps);
    this.time.value = number(this.playhead) + ' s';
  }
  private renderTracks(clip: AnimationClip | null): void {
    const context = JSON.stringify([clip, this.fps, [...this.selected]]);
    if (context === this.trackContext) return;
    this.trackContext = context;
    const rows = clip?.tracks.map((track, trackIndex) => {
      const row = document.createElement('div'); row.className = 'timeline-track';
      const label = document.createElement('span'); label.className = 'timeline-track-name';
      label.textContent = `${track.target} ${track.id} · ${track.property}`; label.title = label.textContent;
      const keys = document.createElement('div'); keys.className = 'timeline-track-keys';
      keys.setAttribute('role', 'group'); keys.setAttribute('aria-label', label.textContent);
      for (const key of track.keys) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'timeline-key';
        button.dataset.key = identity(track, key.time);
        button.dataset.trackIndex = String(trackIndex);
        button.dataset.keyTime = String(key.time);
        button.textContent = `◆ ${number(key.time * this.fps)}`;
        button.title = `${label.textContent}, frame ${number(key.time * this.fps)}, ${number(key.time)} s, value ${number(displayValue(track.property, key.value))}`;
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-pressed', String(this.selected.has(button.dataset.key)));
        keys.append(button);
      }
      row.append(label, keys); return row;
    }) ?? [];
    if (!rows.length) {
      const empty = document.createElement('p'); empty.className = 'timeline-note';
      empty.textContent = clip ? 'No keys. Select a bone or artwork, choose a channel, then Insert key.' : 'Create a named clip to begin animating.';
      this.tracks.replaceChildren(empty);
    } else this.tracks.replaceChildren(...rows);
  }
  private selectedKeys(): SelectedKey[] {
    const result: SelectedKey[] = [];
    this.clip()?.tracks.forEach((track, index) => {
      for (const key of track.keys) if (this.selected.has(identity(track, key.time))) result.push({ track, key, ref: { track: index, time: key.time } });
    });
    return result;
  }
  private selectKey(event: MouseEvent): void {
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
    this.playhead = Math.min(this.clip()?.duration ?? 0, seconds);
    this.renderTransport();
    this.options.onPreview();
  }
  private togglePlayback(): void {
    if (this.running) { this.pause(); return; }
    if (!this.prepare()) return;
    const clip = this.clip(), doc = this.options.getDocument();
    if (!clip || !doc?.animating) return;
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
