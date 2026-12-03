import { pathData } from '../import/path.ts';
import type { PaintStyle, SceneNode, SvgScene } from '../scene/types.ts';

export type EditorTool = 'select' | 'pan';
export interface Camera { readonly x: number; readonly y: number; readonly zoom: number }
export interface SelectionBounds { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface StageOptions {
  readonly onSelect: (id: string | null) => void;
  readonly onCameraChange: (camera: Camera) => void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MIN_ZOOM = 0.01;
const MAX_ZOOM = 16;
const FIT_PADDING = 48;
let nextClipId = 0;

function svgElement<K extends keyof SVGElementTagNameMap>(document: Document, tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}

function finite(value: number, label: string): number {
  if (!Number.isFinite(value)) throw new Error(`${label} must be finite`);
  return value;
}

function transform(element: SVGElement, components: readonly number[], label: string): void {
  if (components.length !== 6) throw new Error(`Invalid transform for ${label}`);
  for (const component of components) finite(component, `Transform for ${label}`);
  element.setAttribute('transform', `matrix(${components.join(' ')})`);
}

function paint(element: SVGElement, style: PaintStyle): void {
  element.setAttribute('fill', style.fill ?? 'none');
  element.setAttribute('stroke', style.stroke ?? 'none');
  element.setAttribute('fill-rule', style.fillRule);
  element.setAttribute('fill-opacity', String(style.fillOpacity));
  element.setAttribute('stroke-opacity', String(style.strokeOpacity));
  element.setAttribute('stroke-width', String(style.strokeWidth));
  element.setAttribute('stroke-linecap', style.lineCap);
  element.setAttribute('stroke-linejoin', style.lineJoin);
  element.setAttribute('stroke-miterlimit', String(style.miterLimit));
  element.setAttribute('stroke-dasharray', style.dashArray.length ? style.dashArray.join(' ') : 'none');
  element.setAttribute('stroke-dashoffset', String(style.dashOffset));
}

interface StageNode {
  readonly element: SVGGraphicsElement;
  readonly visible: boolean;
}
interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly camera: Camera;
  readonly pan: boolean;
  readonly selectedId: string | null;
  moved: boolean;
}

/** A view of normalized artwork only; all selection and camera state is separate from the scene. */
export class ArtworkStage {
  private readonly svg: SVGSVGElement;
  private readonly cameraElement: SVGGElement;
  private readonly artwork: SVGGElement;
  private readonly background: SVGRectElement;
  private readonly clipRect: SVGRectElement;
  private readonly clipDefinitions: SVGDefsElement;
  private readonly clipIdPrefix: string;
  private readonly outline: SVGRectElement;
  private readonly observer: ResizeObserver;
  private readonly window: Window & typeof globalThis;
  private readonly options: StageOptions;
  private nodes = new Map<string, StageNode>();
  private scene: SvgScene | null = null;
  private selectedId: string | null = null;
  private camera: Camera = { x: 0, y: 0, zoom: 1 };
  private tool: EditorTool = 'select';
  private fitted = true;
  private width = 0;
  private height = 0;
  private space = false;
  private drag: Drag | null = null;
  private pendingClick: { readonly id: string | null; readonly suppress: boolean } | null = null;
  private destroyed = false;

  constructor(host: HTMLElement, options: StageOptions) {
    this.options = options;
    const document = host.ownerDocument;
    const window = document.defaultView;
    if (!window) throw new Error('Artwork stage requires a browser window');
    this.window = window;
    this.svg = svgElement(document, 'svg');
    this.svg.id = 'stage';
    this.svg.setAttribute('tabindex', '0');
    this.svg.setAttribute('role', 'img');
    this.svg.setAttribute('aria-label', 'Artwork stage');
    this.svg.setAttribute('width', '100%');
    this.svg.setAttribute('height', '100%');
    this.svg.style.display = 'block';
    this.svg.style.touchAction = 'none';
    this.svg.dataset.tool = this.tool;

    const definitions = svgElement(document, 'defs');
    const clip = svgElement(document, 'clipPath');
    const stageId = ++nextClipId;
    this.clipIdPrefix = `stage-${stageId}-clip-`;
    clip.id = `stage-artboard-clip-${stageId}`;
    clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
    this.clipRect = svgElement(document, 'rect');
    clip.append(this.clipRect);
    definitions.append(clip);
    this.clipDefinitions = svgElement(document, 'defs');
    this.cameraElement = svgElement(document, 'g');
    this.cameraElement.id = 'stage-camera';
    this.background = svgElement(document, 'rect');
    this.background.setAttribute('fill', 'var(--color-artboard)');
    this.background.setAttribute('pointer-events', 'all');
    this.background.setAttribute('display', 'none');
    this.artwork = svgElement(document, 'g');
    this.artwork.setAttribute('clip-path', `url(#${clip.id})`);
    this.outline = svgElement(document, 'rect');
    this.outline.id = 'selection-outline';
    this.outline.setAttribute('fill', 'none');
    this.outline.setAttribute('stroke', 'var(--color-selection)');
    this.outline.setAttribute('stroke-width', '1.5');
    this.outline.setAttribute('vector-effect', 'non-scaling-stroke');
    this.outline.setAttribute('pointer-events', 'none');
    this.outline.setAttribute('display', 'none');
    this.cameraElement.append(this.background, this.artwork, this.outline);
    this.svg.append(definitions, this.clipDefinitions, this.cameraElement);
    host.append(this.svg);

    this.svg.addEventListener('pointerdown', this.onPointerDown);
    this.svg.addEventListener('pointermove', this.onPointerMove);
    this.svg.addEventListener('pointerup', this.onPointerUp);
    this.svg.addEventListener('pointercancel', this.onPointerCancel);
    this.svg.addEventListener('lostpointercapture', this.onLostCapture);
    this.svg.addEventListener('click', this.onClick);
    this.svg.addEventListener('auxclick', this.onAuxClick);
    this.svg.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    this.observer = new ResizeObserver(this.onResize);
    this.observer.observe(host);
    const size = this.svg.getBoundingClientRect();
    this.width = size.width;
    this.height = size.height;
    this.renderCamera();
  }

  setScene(scene: SvgScene): void {
    this.assertAlive();
    if (!(finite(scene.width, 'Artboard width') > 0) || !(finite(scene.height, 'Artboard height') > 0)) {
      throw new Error('Artboard dimensions must be positive');
    }
    const nodes = new Map<string, StageNode>();
    const definitions = this.svg.ownerDocument.createDocumentFragment();
    const clipIds = new Map<string, string>();
    for (const definition of scene.clipPaths) {
      if (!definition.id || clipIds.has(definition.id)) {
        throw new Error(`Duplicate or empty clip definition ID: ${definition.id}`);
      }
      if (definition.units !== 'userSpaceOnUse' && definition.units !== 'objectBoundingBox') {
        throw new Error(`Invalid clip units for ${definition.id}`);
      }
      const clip = svgElement(this.svg.ownerDocument, 'clipPath');
      clip.id = `${this.clipIdPrefix}${clipIds.size}`;
      clipIds.set(definition.id, clip.id);
      clip.setAttribute('clipPathUnits', definition.units);
      if (!definition.display) clip.setAttribute('display', 'none');
      transform(clip, definition.transform, definition.id);
      for (const shape of definition.shapes) {
        const path = svgElement(this.svg.ownerDocument, 'path');
        transform(path, shape.transform, definition.id);
        path.setAttribute('d', pathData(shape.commands));
        path.setAttribute('clip-rule', shape.clipRule);
        if (!shape.visible) path.setAttribute('display', 'none');
        clip.append(path);
      }
      definitions.append(clip);
    }
    const build = (node: SceneNode, parentVisible: boolean): SVGGraphicsElement => {
      if (!node.id || nodes.has(node.id)) throw new Error(`Duplicate or empty scene node ID: ${node.id}`);
      if (node.clipPath !== null && !clipIds.has(node.clipPath)) {
        throw new Error(`Unknown clip definition for ${node.id}: ${node.clipPath}`);
      }
      finite(node.opacity, `Opacity for ${node.id}`);
      const element = node.kind === 'group'
        ? svgElement(this.svg.ownerDocument, 'g')
        : svgElement(this.svg.ownerDocument, 'path');
      element.dataset.nodeId = node.id;
      transform(element, node.transform, node.id);
      if (node.clipPath !== null) element.setAttribute('clip-path', `url(#${clipIds.get(node.clipPath)!})`);
      element.setAttribute('opacity', String(node.opacity));
      if (!node.visible) element.setAttribute('display', 'none');
      paint(element, node.paint);
      const visible = parentVisible && node.visible;
      nodes.set(node.id, { element, visible });
      if (node.kind === 'group') {
        for (const child of node.children) element.append(build(child, visible));
      } else {
        element.setAttribute('d', pathData(node.commands));
      }
      return element;
    };
    // Build off-DOM first: invalid data leaves the previous scene intact.
    const root = build(scene.root, true);
    this.endDrag();
    this.pendingClick = null;
    this.scene = scene;
    this.selectedId = null;
    this.nodes = nodes;
    this.clipDefinitions.replaceChildren(definitions);
    this.artwork.replaceChildren(root);
    for (const rect of [this.background, this.clipRect]) {
      rect.setAttribute('width', String(scene.width));
      rect.setAttribute('height', String(scene.height));
    }
    this.background.dataset.nodeId = scene.root.id;
    this.background.removeAttribute('display');
    this.renderSelection();
    this.fit();
  }

  select(id: string | null): void {
    this.assertAlive();
    if (id !== null && !this.nodes.has(id)) throw new Error(`Unknown scene node: ${id}`);
    this.selectedId = id;
    this.renderSelection();
  }

  setTool(tool: EditorTool): void {
    this.assertAlive();
    if (tool !== 'select' && tool !== 'pan') throw new Error(`Unknown editor tool: ${tool}`);
    this.tool = tool;
    this.svg.dataset.tool = tool;
  }

  fit(): void {
    this.assertAlive();
    this.fitted = true;
    if (!this.scene) return;
    const size = this.svg.getBoundingClientRect();
    this.width = size.width;
    this.height = size.height;
    if (!this.width || !this.height) return;
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
      Math.min(Math.max(1, this.width - 2 * FIT_PADDING) / this.scene.width,
        Math.max(1, this.height - 2 * FIT_PADDING) / this.scene.height)));
    this.updateCamera((this.width - this.scene.width * zoom) / 2,
      (this.height - this.scene.height * zoom) / 2, zoom);
  }

  zoomBy(factor: number): void {
    this.assertAlive();
    if (!(finite(factor, 'Zoom factor') > 0)) throw new Error('Zoom factor must be positive');
    if (!this.scene) return;
    this.zoomAt(factor, this.width / 2, this.height / 2);
  }

  selectionBounds(): SelectionBounds | null {
    this.assertAlive();
    if (!this.scene || this.selectedId === null) return null;
    if (this.selectedId === this.scene.root.id) {
      return { x: 0, y: 0, width: this.scene.width, height: this.scene.height };
    }
    const node = this.nodes.get(this.selectedId);
    if (!node) throw new Error(`Unknown selected scene node: ${this.selectedId}`);
    if (!node.visible) return null;
    const nodeMatrix = node.element.getCTM();
    const cameraMatrix = this.cameraElement.getCTM();
    if (!nodeMatrix || !cameraMatrix) throw new Error('Cannot measure selection outside a rendered SVG viewport');
    const relative = cameraMatrix.inverse().multiply(nodeMatrix);
    const box = node.element.getBBox();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const corners = [[box.x, box.y], [box.x + box.width, box.y],
      [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]] as const;
    for (const [x, y] of corners) {
      const px = relative.a * x + relative.c * y + relative.e;
      const py = relative.b * x + relative.d * y + relative.f;
      finite(px, 'Selection x');
      finite(py, 'Selection y');
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
    return {
      x: minX, y: minY,
      width: finite(maxX - minX, 'Selection width'), height: finite(maxY - minY, 'Selection height'),
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.endDrag();
    this.observer.disconnect();
    this.svg.removeEventListener('pointerdown', this.onPointerDown);
    this.svg.removeEventListener('pointermove', this.onPointerMove);
    this.svg.removeEventListener('pointerup', this.onPointerUp);
    this.svg.removeEventListener('pointercancel', this.onPointerCancel);
    this.svg.removeEventListener('lostpointercapture', this.onLostCapture);
    this.svg.removeEventListener('click', this.onClick);
    this.svg.removeEventListener('auxclick', this.onAuxClick);
    this.svg.removeEventListener('wheel', this.onWheel);
    this.window.removeEventListener('keydown', this.onKeyDown);
    this.window.removeEventListener('keyup', this.onKeyUp);
    this.window.removeEventListener('blur', this.onBlur);
    this.svg.remove();
    this.nodes.clear();
    this.scene = null;
    this.destroyed = true;
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error('Artwork stage has been destroyed');
  }

  private renderCamera(): void {
    this.cameraElement.setAttribute('transform', `translate(${this.camera.x} ${this.camera.y}) scale(${this.camera.zoom})`);
  }

  private updateCamera(x: number, y: number, zoom: number): void {
    finite(x, 'Camera x');
    finite(y, 'Camera y');
    finite(zoom, 'Camera zoom');
    if (x === this.camera.x && y === this.camera.y && zoom === this.camera.zoom) return;
    this.camera = { x, y, zoom };
    this.renderCamera();
    this.renderSelection();
    this.options.onCameraChange({ ...this.camera });
  }

  private zoomAt(factor: number, x: number, y: number): void {
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.camera.zoom * factor));
    const ratio = zoom / this.camera.zoom;
    this.fitted = false;
    this.updateCamera(x - (x - this.camera.x) * ratio, y - (y - this.camera.y) * ratio, zoom);
  }

  private renderSelection(): void {
    const bounds = this.selectionBounds();
    if (!bounds) {
      this.outline.setAttribute('display', 'none');
      return;
    }
    const padding = 3 / this.camera.zoom;
    this.outline.setAttribute('x', String(bounds.x - padding));
    this.outline.setAttribute('y', String(bounds.y - padding));
    this.outline.setAttribute('width', String(bounds.width + 2 * padding));
    this.outline.setAttribute('height', String(bounds.height + 2 * padding));
    this.outline.removeAttribute('display');
  }

  private hit(target: EventTarget | null): string | null {
    if (!(target instanceof this.window.Element)) return null;
    const element = target.closest('[data-node-id]');
    if (!element || !this.svg.contains(element)) return null;
    const id = element.getAttribute('data-node-id');
    if (element === this.background) return id;
    return id !== null && this.nodes.get(id)?.visible ? id : null;
  }

  private endDrag(): void {
    const drag = this.drag;
    this.drag = null;
    delete this.svg.dataset.panning;
    if (drag && this.svg.hasPointerCapture(drag.pointerId)) this.svg.releasePointerCapture(drag.pointerId);
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (this.drag || (event.button !== 0 && event.button !== 1)) return;
    const pan = event.button === 1 || this.tool === 'pan' || this.space;
    this.svg.focus({ preventScroll: true });
    this.pendingClick = null;
    this.drag = {
      pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      camera: this.camera, pan, selectedId: this.hit(event.target), moved: false,
    };
    this.svg.setPointerCapture(event.pointerId);
    if (pan) {
      event.preventDefault();
      this.svg.dataset.panning = 'true';
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (!drag.pan) return;
    event.preventDefault();
    if (dx || dy) this.fitted = false;
    this.updateCamera(drag.camera.x + dx, drag.camera.y + dy, drag.camera.zoom);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.pendingClick = { id: drag.selectedId, suppress: drag.pan || drag.moved };
    this.endDrag();
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (this.drag?.pointerId !== event.pointerId) return;
    this.pendingClick = { id: null, suppress: true };
    this.endDrag();
  };

  private readonly onLostCapture = (event: PointerEvent): void => {
    if (this.drag?.pointerId !== event.pointerId) return;
    this.pendingClick = { id: null, suppress: true };
    this.endDrag();
  };

  private readonly onClick = (event: MouseEvent): void => {
    const pending = this.pendingClick;
    this.pendingClick = null;
    if (event.button !== 0 || pending?.suppress || this.tool === 'pan' || this.space) return;
    const id = pending ? pending.id : this.hit(event.target);
    this.options.onSelect(id);
  };

  private readonly onAuxClick = (event: MouseEvent): void => {
    if (event.button === 1) event.preventDefault();
    this.pendingClick = null;
  };

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (!this.scene) return;
    const rect = this.svg.getBoundingClientRect();
    const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
    const exponent = Math.max(-4, Math.min(4, -event.deltaY * units * 0.0015));
    this.zoomAt(Math.exp(exponent), event.clientX - rect.left, event.clientY - rect.top);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof this.window.Element &&
      target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
    if (target === this.svg || target === this.svg.ownerDocument.body) event.preventDefault();
    this.space = true;
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (event.code === 'Space') this.space = false;
  };

  private readonly onBlur = (): void => {
    this.space = false;
    this.pendingClick = { id: null, suppress: true };
    this.endDrag();
  };

  private readonly onResize = (): void => {
    if (this.destroyed) return;
    const size = this.svg.getBoundingClientRect();
    if (size.width === this.width && size.height === this.height) return;
    if (this.fitted) {
      this.fit();
      return;
    }
    const dx = (size.width - this.width) / 2;
    const dy = (size.height - this.height) / 2;
    this.width = size.width;
    this.height = size.height;
    this.updateCamera(this.camera.x + dx, this.camera.y + dy, this.camera.zoom);
  };
}
