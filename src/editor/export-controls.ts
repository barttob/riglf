import { bakePosterSvg, type BakeOptions } from '../export/bake.ts';
import type { ProjectFile } from '../project/types.ts';
import { compileRuntimeAsset, encodeRuntimeAsset, type RuntimeArtboard, type RuntimeAsset } from '../runtime/asset.ts';
import type { SvgExportRequest, SvgExportResponse, SvgExportResult } from './export-worker.ts';

/** A completed-edit snapshot; exporting reads it and never writes the document. */
export interface ExportSource { readonly project: ProjectFile; readonly artboardId: string }
export interface ExportControlsOptions {
  /** Throws an actionable Error when nothing can be exported. */
  readonly source: () => ExportSource;
  readonly download: (filename: string, text: string, type: string) => void;
  readonly announce: (message: string) => void;
  readonly signal: AbortSignal;
}
type Format = 'json' | 'svg';
interface Output { readonly filename: string; readonly text: string; readonly type: string }

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error('Missing export element ' + id);
  return value as T;
}
function bytes(count: number): string {
  return count < 1024 ? `${count} B` : count < 1024 * 1024 ? `${(count / 1024).toFixed(1)} KiB` : `${(count / 1024 / 1024).toFixed(2)} MiB`;
}
async function gzipSize(text: string): Promise<number | null> {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return (await new Response(stream).arrayBuffer()).byteLength;
}
const safeName = (name: string) => name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'animation';
const attribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const EXPLAIN: Record<Format, string> = {
  json: 'Interactive playback: the JSON asset holds the rig, deformation and every clip of every artboard. The @riglf/player runtime evaluates it live at any size and frame rate, with clip switching, crossfades, bone overrides and events. Requires JavaScript.',
  svg: 'Baked motion: one clip range stored as SVG animation. Plays without JavaScript, including in an <img>. The deviation below measures interpolation at checked times and excludes coordinate rounding.',
};

/** Export window: interactive JSON or baked SVG plus poster, with size and fidelity feedback. */
export class ExportControls {
  private readonly options: ExportControlsOptions;
  private readonly dialog = element<HTMLDialogElement>('export-dialog');
  private readonly clip = element<HTMLSelectElement>('export-clip');
  private readonly start = element<HTMLInputElement>('export-start');
  private readonly end = element<HTMLInputElement>('export-end');
  private readonly playback = element<HTMLSelectElement>('export-playback');
  private readonly fps = element<HTMLSelectElement>('export-fps');
  private readonly sampling = element<HTMLSelectElement>('export-sampling');
  private readonly tolerance = element<HTMLInputElement>('export-tolerance');
  private readonly quality = element<HTMLSelectElement>('export-quality');
  private readonly width = element<HTMLInputElement>('export-width');
  private readonly height = element<HTMLInputElement>('export-height');
  private readonly viewBox = element<HTMLInputElement>('export-viewbox');
  private readonly posterTime = element<HTMLInputElement>('export-poster-time');
  private readonly preview = element<HTMLImageElement>('export-preview');
  private readonly summary = element<HTMLElement>('export-summary');
  private readonly error = element<HTMLElement>('export-error');
  private readonly downloadButton = element<HTMLButtonElement>('export-download');
  private readonly posterButton = element<HTMLButtonElement>('export-poster');
  private asset: RuntimeAsset | null = null;
  private runtimeSource = '';
  private board: RuntimeArtboard | null = null;
  private name = 'animation';
  private output: Output | null = null;
  private poster: Output | null = null;
  private previewUrl: string | null = null;
  private generation = 0;
  private cancelBake: (() => void) | null = null;

  constructor(options: ExportControlsOptions) {
    this.options = options;
    const { signal } = options;
    element('close-export').addEventListener('click', () => this.dialog.close(), { signal });
    const close = () => { this.generation++; this.cancelBake?.(); this.release(); };
    this.dialog.addEventListener('close', close, { signal });
    signal.addEventListener('abort', close, { once: true });
    for (const radio of this.dialog.querySelectorAll<HTMLInputElement>('input[name="export-format"]')) radio.addEventListener('change', () => this.refresh(), { signal });
    for (const field of [this.start, this.end, this.playback, this.fps, this.sampling, this.tolerance, this.quality, this.width, this.height, this.viewBox, this.posterTime]) {
      field.addEventListener('change', () => this.refresh(), { signal });
    }
    this.clip.addEventListener('change', () => { this.resetRange(); this.refresh(); }, { signal });
    this.downloadButton.addEventListener('click', () => this.save(this.output), { signal });
    this.posterButton.addEventListener('click', () => this.save(this.poster), { signal });
  }

  /** Compiles a snapshot of the current project; later edits need the window reopened. */
  open(): void {
    const { project, artboardId } = this.options.source();
    this.asset = compileRuntimeAsset(project);
    this.runtimeSource = encodeRuntimeAsset(this.asset);
    this.board = this.asset.artboards.find(board => board.id === artboardId) ?? null;
    if (!this.board) throw new Error('The active artboard could not be exported.');
    this.name = safeName(project.name);
    const svgRadio = this.radio('svg');
    svgRadio.disabled = this.board.clips.length === 0;
    if (svgRadio.disabled) this.radio('json').checked = true;
    this.clip.replaceChildren(...this.board.clips.map(clip => new Option(`${clip.name} (${clip.duration} s)`, clip.id)));
    const { width, height } = this.board.scene;
    this.width.value = String(width); this.height.value = String(height);
    this.viewBox.value = `0 0 ${width} ${height}`;
    this.resetRange();
    if (!this.dialog.open) this.dialog.showModal();
    void this.refresh();
  }

  private radio(format: Format): HTMLInputElement {
    return this.dialog.querySelector<HTMLInputElement>(`input[name="export-format"][value="${format}"]`)!;
  }
  private get format(): Format { return this.radio('svg').checked ? 'svg' : 'json'; }
  private resetRange(): void {
    const clip = this.board?.clips.find(c => c.id === this.clip.value);
    this.start.value = '0'; this.posterTime.value = '0';
    this.end.value = clip ? String(clip.duration) : '';
    this.end.max = this.start.max = this.posterTime.max = clip ? String(clip.duration) : '';
  }
  private bakeOptions(): BakeOptions {
    const number = (input: HTMLInputElement, label: string) => {
      const value = Number(input.value);
      if (input.value.trim() === '' || !Number.isFinite(value)) throw new Error(`${label} must be a number`);
      return value;
    };
    const box = this.viewBox.value.trim().split(/[\s,]+/).map(Number);
    if (box.length !== 4 || !box.every(Number.isFinite)) throw new Error('viewBox needs four numbers: x y width height');
    return { artboard: this.board!.id, clip: this.clip.value, start: number(this.start, 'Start'), end: number(this.end, 'End'),
      fps: Number(this.fps.value), loop: this.playback.value === 'loop', precision: Number(this.quality.value),
      ...(this.sampling.value === 'adaptive' ? { tolerance: number(this.tolerance, 'Tolerance') } : {}),
      width: number(this.width, 'Width'), height: number(this.height, 'Height'),
      viewBox: { x: box[0]!, y: box[1]!, width: box[2]!, height: box[3]! } };
  }

  private async refresh(): Promise<void> {
    if (!this.asset || !this.board) return;
    const generation = ++this.generation, format = this.format;
    this.cancelBake?.();
    element('export-svg-options').hidden = format !== 'svg';
    this.tolerance.closest('label')!.hidden = this.sampling.value !== 'adaptive';
    this.posterButton.hidden = format !== 'svg';
    element('export-explain').textContent = EXPLAIN[format] + (this.board.clips.length ? '' : ' This artboard has no clips, so only JSON (rest pose) can be exported.');
    const rows: [string, string][] = [];
    try {
      if (format === 'json') {
        const text = this.runtimeSource;
        this.output = { filename: `${this.name}.riglf-runtime.json`, text, type: 'application/json' };
        this.poster = null;
        rows.push(['Format', `riglf-runtime v${this.asset.version}`],
          ['Artboards', String(this.asset.artboards.length)],
          ['Clips', this.board.clips.map(c => c.name).join(', ') || 'none (rest pose)'],
          ['Fidelity', 'Exact: evaluated live with the editor’s evaluator']);
        this.setPreview(bakePosterSvg(this.asset, { artboard: this.board.id, clip: this.board.clips[0]?.id ?? null }));
        const src = JSON.stringify('./' + encodeURIComponent(this.output.filename));
        this.snippet(`<!-- Run npm run package:player in Riglf, then copy packages/player/dist/ as riglf-player/ beside this HTML. Serve the HTML, JSON and riglf-player/ over HTTP. -->\n<canvas id="arm" style="width:${this.board.scene.width}px;height:${this.board.scene.height}px"></canvas>\n<script type="module">\n  import { AnimationPlayer } from './riglf-player/index.js';\n  const player = await AnimationPlayer.load({ canvas: document.getElementById('arm'), src: ${src} });\n</script>`);
      } else {
        const options = this.bakeOptions(), clip = this.board.clips.find(c => c.id === options.clip)!;
        const posterTime = Number(this.posterTime.value);
        this.error.hidden = true;
        this.downloadButton.disabled = this.posterButton.disabled = true;
        this.output = this.poster = null;
        this.release();
        this.snippet('');
        this.rows([['Status', 'Preparing SVG…']]);
        const { svg: text, poster: posterText, fidelity, fixed } = await this.bake({ source: this.runtimeSource, options, posterTime });
        if (generation !== this.generation) return;
        const base = `${this.name}-${safeName(clip.name)}`;
        this.output = { filename: `${base}.svg`, text, type: 'image/svg+xml' };
        this.poster = { filename: `${base}-poster.svg`, text: posterText, type: 'image/svg+xml' };
        rows.push(['Timing', `${options.start}–${options.end} s · ${options.loop ? 'loops' : 'plays once, holds last frame'}`],
          ['Samples', options.tolerance === undefined ? `${fidelity.samples} at ${options.fps}/s`
            : `${fidelity.samples} adaptive (fixed rate would use ${fidelity.fixedSamples} at ${options.fps}/s)`],
          ['Measured deviation', `${fidelity.maxDeviation.toFixed(3)} artboard units (near ${fidelity.at.toFixed(3)} s)`
            + (options.tolerance === undefined ? '' : ` · tolerance ${options.tolerance}`)]);
        if (fixed && 'error' in fixed) rows.push(['Fixed-rate comparison', fixed.error]);
        else if (fixed) {
          const size = new Blob([text]).size;
          rows.push(['Versus fixed rate', `${bytes(fixed.bytes)} → ${bytes(size)} (${Math.round((size / fixed.bytes - 1) * 100)}%) · `
            + `deviation ${fixed.deviation.toFixed(3)} → ${fidelity.maxDeviation.toFixed(3)}`]);
        }
        rows.push(['Poster', `${bytes(new Blob([posterText]).size)} · frame at ${posterTime} s`]);
        this.setPreview(text);
        this.snippet(`<picture>\n  <source srcset="${attribute(this.poster.filename)}" media="(prefers-reduced-motion: reduce)">\n  <img src="${attribute(this.output.filename)}" width="${options.width}" height="${options.height}" alt="${attribute(clip.name)}">\n</picture>`);
      }
      const size = new Blob([this.output.text]).size;
      rows.unshift(['File size', bytes(size)]);
      this.error.hidden = true; this.downloadButton.disabled = false; this.posterButton.disabled = false;
      void gzipSize(this.output.text).then(gzip => {
        if (gzip !== null && generation === this.generation) this.rows([['File size', `${bytes(size)} (${bytes(gzip)} gzip)`], ...rows.slice(1)]);
      });
    } catch (error) {
      if (generation !== this.generation) return;
      this.output = this.poster = null;
      this.release();
      this.snippet('');
      this.error.textContent = error instanceof Error ? error.message : String(error);
      this.error.hidden = false; this.downloadButton.disabled = true; this.posterButton.disabled = true;
    }
    this.rows(rows);
  }
  private bake(request: SvgExportRequest): Promise<SvgExportResult> {
    const worker = new Worker(new URL('./export-worker.js', import.meta.url), { type: 'module' });
    return new Promise((resolve, reject) => {
      const finish = () => { worker.terminate(); this.cancelBake = null; };
      this.cancelBake = () => { finish(); reject(new Error('Export cancelled')); };
      worker.onmessage = ({ data }: MessageEvent<SvgExportResponse>) => {
        finish();
        if ('error' in data) reject(new Error(data.error));
        else resolve(data);
      };
      worker.onerror = event => { finish(); reject(new Error(event.message || 'Could not start SVG export')); };
      worker.postMessage(request);
    });
  }
  private rows(rows: readonly [string, string][]): void {
    this.summary.replaceChildren(...rows.flatMap(([term, value]) => {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = term; dd.textContent = value;
      return [dt, dd];
    }));
  }
  private snippet(text: string): void { element('export-snippet').textContent = text; }
  private setPreview(svg: string): void {
    this.release();
    this.previewUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    this.preview.src = this.previewUrl;
  }
  private release(): void {
    if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
    this.previewUrl = null;
    this.preview.removeAttribute('src');
  }
  private save(output: Output | null): void {
    if (!output) return;
    this.options.download(output.filename, output.text, output.type);
    this.options.announce(`Export download started · ${output.filename}`);
  }
}
