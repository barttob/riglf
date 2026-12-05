import type { Affine } from '../math/affine.ts';
import { decodeRuntimeAsset, evaluateRuntimeClip, type RuntimeArtboard, type RuntimeAsset } from '../runtime/asset.ts';
import { CanvasRenderer } from './render.ts';

export type Fit = 'contain' | 'cover' | 'fill' | 'none';
const FITS: readonly Fit[] = ['contain', 'cover', 'fill', 'none'];
/** Longest frame step after a stall (hidden tab, debugger); avoids jumping ahead. */
const MAX_STEP_SECONDS = 0.1;

export interface PlayerOptions {
  readonly canvas: HTMLCanvasElement;
  /** Exactly one of `src` (URL fetched as JSON), `source` (JSON text) or `asset` (decoded). */
  readonly src?: string | URL;
  readonly source?: string;
  readonly asset?: RuntimeAsset;
  /** Artboard ID; defaults to the first. */
  readonly artboard?: string;
  /** Clip ID or name; defaults to the artboard's first clip (rest pose when it has none). */
  readonly clip?: string;
  readonly autoplay?: boolean;
  readonly loop?: boolean;
  readonly speed?: number;
  readonly fit?: Fit;
  /** Device pixels per CSS pixel; defaults to `devicePixelRatio` and follows its changes. */
  readonly pixelRatio?: number;
  /** CSS color painted behind the artwork; null (default) keeps the canvas transparent. */
  readonly background?: string | null;
  readonly signal?: AbortSignal;
  /** Called when a frame fails to evaluate or draw; playback pauses. */
  readonly onError?: (error: Error) => void;
}

function positive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive finite number`);
  return value;
}
function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }

async function readAsset(options: PlayerOptions): Promise<RuntimeAsset> {
  const sources = [options.src, options.source, options.asset].filter(value => value !== undefined).length;
  if (sources !== 1) throw new Error('Provide exactly one of src, source or asset');
  if (options.asset) return options.asset;
  let text = options.source;
  if (text === undefined) {
    const url = String(options.src);
    let response: Response;
    try { response = await fetch(url, { signal: options.signal ?? null, credentials: 'same-origin' }); }
    catch (error) {
      if (options.signal?.aborted) throw error;
      throw new Error(`Could not load animation ${url}: ${asError(error).message}`);
    }
    if (!response.ok) throw new Error(`Could not load animation ${url}: HTTP ${response.status}`);
    text = await response.text();
  }
  try { return decodeRuntimeAsset(text); }
  catch (error) { throw new Error(`Invalid animation asset: ${asError(error).message}`); }
}

/** Framework-independent canvas player for Riglf runtime assets. */
export class AnimationPlayer {
  readonly asset: RuntimeAsset;
  readonly artboard: RuntimeArtboard;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: CanvasRenderer;
  private readonly background: string | null;
  private readonly onError: ((error: Error) => void) | undefined;
  private readonly fixedRatio: number | undefined;
  private readonly observer: ResizeObserver | null;
  private ratioQuery: MediaQueryList | null = null;
  private readonly onRatio = (): void => { this.watchRatio(); this.layout(); };
  private clipId: string | null;
  private seconds = 0;
  private looping: boolean;
  private rate: number;
  private fitMode: Fit;
  private frame = 0;
  private last: number | null = null;
  private destroyed = false;

  /** Loads, validates and draws the first frame. Rejects with an actionable error; never draws partial data. */
  static async load(options: PlayerOptions): Promise<AnimationPlayer> {
    const asset = await readAsset(options);
    options.signal?.throwIfAborted();
    const player = new AnimationPlayer(asset, options);
    if (options.autoplay ?? true) player.play();
    return player;
  }

  private constructor(asset: RuntimeAsset, options: PlayerOptions) {
    const artboard = options.artboard === undefined ? asset.artboards[0]! : asset.artboards.find(board => board.id === options.artboard);
    if (!artboard) throw new Error(`Unknown artboard ${options.artboard}`);
    this.asset = asset;
    this.artboard = artboard;
    this.clipId = options.clip === undefined ? artboard.clips[0]?.id ?? null : this.findClip(options.clip);
    this.looping = options.loop ?? true;
    this.rate = positive(options.speed ?? 1, 'Speed');
    this.fitMode = this.checkFit(options.fit ?? 'contain');
    this.fixedRatio = options.pixelRatio === undefined ? undefined : positive(options.pixelRatio, 'Pixel ratio');
    this.background = options.background ?? null;
    this.onError = options.onError;
    this.canvas = options.canvas;
    this.renderer = new CanvasRenderer(this.canvas);
    this.pinIntrinsicSize();
    this.observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.layout());
    this.observer?.observe(this.canvas);
    if (this.fixedRatio === undefined) this.watchRatio();
    this.layout();
  }

  get clips(): readonly { readonly id: string; readonly name: string; readonly duration: number }[] {
    return this.artboard.clips.map(({ id, name, duration }) => ({ id, name, duration }));
  }
  get clip(): string | null { return this.clipId; }
  get duration(): number { return this.clipId === null ? 0 : this.artboard.clips.find(c => c.id === this.clipId)!.duration; }
  get time(): number { return this.seconds; }
  get playing(): boolean { return this.frame !== 0; }
  get speed(): number { return this.rate; }
  get loop(): boolean { return this.looping; }
  get fit(): Fit { return this.fitMode; }
  get pixelRatio(): number { return this.fixedRatio ?? (globalThis.devicePixelRatio || 1); }

  /** Plays the current clip, or switches to `clip` (ID or name) from time 0. */
  play(clip?: string, options: { readonly loop?: boolean } = {}): void {
    this.alive();
    if (clip !== undefined) { this.clipId = this.findClip(clip); this.seconds = 0; }
    if (options.loop !== undefined) this.looping = options.loop;
    if (this.clipId === null) { this.draw(); return; }
    if (!this.looping && this.seconds >= this.duration) this.seconds = 0;
    if (this.frame === 0) { this.last = null; this.frame = requestAnimationFrame(this.tick); }
    this.draw();
  }
  pause(): void {
    this.alive();
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }
  /** Absolute clip seconds; play-once clamps to [0,duration], loops wrap to [0,duration). */
  seek(seconds: number): void {
    this.alive();
    if (!Number.isFinite(seconds)) throw new Error('Seek time must be finite');
    this.seconds = this.normalize(seconds);
    this.draw();
  }
  setSpeed(speed: number): void { this.alive(); this.rate = positive(speed, 'Speed'); }
  setLoop(loop: boolean): void { this.alive(); this.looping = loop; this.seconds = this.normalize(this.seconds); this.draw(); }
  setFit(fit: Fit): void { this.alive(); this.fitMode = this.checkFit(fit); this.draw(); }
  /** Sets the CSS size when given, then re-measures; resizes are otherwise observed automatically. */
  resize(width?: number, height?: number): void {
    this.alive();
    if (width !== undefined) this.canvas.style.width = `${positive(width, 'Width')}px`;
    if (height !== undefined) this.canvas.style.height = `${positive(height, 'Height')}px`;
    this.layout();
  }
  /** Stops playback, removes observers/listeners, frees scratch memory and clears the canvas. Idempotent. */
  destroy(): void {
    if (this.destroyed) return;
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.observer?.disconnect();
    this.ratioQuery?.removeEventListener('change', this.onRatio);
    this.ratioQuery = null;
    this.renderer.dispose();
    this.canvas.getContext('2d')?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.destroyed = true;
  }

  private readonly tick = (now: number): void => {
    if (this.destroyed) return;
    const step = this.last === null ? 0 : Math.min(MAX_STEP_SECONDS, (now - this.last) / 1000) * this.rate;
    this.last = now;
    const next = this.seconds + step;
    if (!this.looping && next >= this.duration) {
      this.seconds = this.duration;
      this.frame = 0;
    } else {
      this.seconds = this.normalize(next);
      this.frame = requestAnimationFrame(this.tick);
    }
    this.draw();
  };

  private normalize(seconds: number): number {
    const duration = this.duration;
    if (duration === 0) return 0;
    if (!this.looping) return Math.max(0, Math.min(duration, seconds));
    const wrapped = seconds % duration;
    return wrapped < 0 ? wrapped + duration : wrapped;
  }
  private findClip(clip: string): string {
    const found = this.artboard.clips.find(c => c.id === clip) ?? this.artboard.clips.find(c => c.name === clip);
    if (!found) throw new Error(`Unknown clip ${clip}; available: ${this.artboard.clips.map(c => c.name).join(', ') || 'none'}`);
    return found.id;
  }
  private checkFit(fit: Fit): Fit {
    if (!FITS.includes(fit)) throw new Error(`Fit must be ${FITS.join(', ')}`);
    return fit;
  }
  private alive(): void { if (this.destroyed) throw new Error('This player was destroyed'); }

  /** A canvas without author CSS sizes itself from its backing store; pin its CSS size once so DPR scaling cannot grow it. */
  private pinIntrinsicSize(): void {
    const canvas = this.canvas, rect = canvas.getBoundingClientRect(), width = canvas.width, height = canvas.height;
    canvas.width = width + 7; canvas.height = height + 7;
    const probe = canvas.getBoundingClientRect();
    canvas.width = width; canvas.height = height;
    if (probe.width !== rect.width) canvas.style.width = `${rect.width}px`;
    if (probe.height !== rect.height) canvas.style.height = `${rect.height}px`;
  }
  private watchRatio(): void {
    this.ratioQuery?.removeEventListener('change', this.onRatio);
    this.ratioQuery = typeof matchMedia === 'undefined' ? null : matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
    this.ratioQuery?.addEventListener('change', this.onRatio);
  }
  private layout(): void {
    if (this.destroyed) return;
    const rect = this.canvas.getBoundingClientRect(), ratio = this.pixelRatio;
    const width = Math.max(0, Math.round(rect.width * ratio)), height = Math.max(0, Math.round(rect.height * ratio));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.draw();
  }
  private view(): Affine {
    const { width, height } = this.artboard.scene, w = this.canvas.width, h = this.canvas.height;
    let sx: number, sy: number;
    if (this.fitMode === 'fill') { sx = w / width; sy = h / height; }
    else {
      const s = this.fitMode === 'contain' ? Math.min(w / width, h / height)
        : this.fitMode === 'cover' ? Math.max(w / width, h / height) : this.pixelRatio;
      sx = sy = s;
    }
    return [sx, 0, 0, sy, (w - width * sx) / 2, (h - height * sy) / 2];
  }
  private draw(): void {
    if (this.destroyed || this.canvas.width === 0 || this.canvas.height === 0) return;
    try {
      const frame = evaluateRuntimeClip(this.asset, this.artboard.id, this.clipId, this.seconds, this.looping);
      this.renderer.render(this.artboard, frame, this.view(), this.background);
    } catch (error) {
      if (this.frame !== 0) cancelAnimationFrame(this.frame);
      this.frame = 0;
      if (this.onError) this.onError(asError(error));
      else throw error;
    }
  }
}
