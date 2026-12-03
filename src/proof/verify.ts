import { ContourRenderer } from '../render/webgl.ts';
import { svgFrame } from '../geometry/svg.ts';
import type { EvaluatedShape } from '../geometry/contours.ts';
import { containsPoint, interiorPoint } from '../geometry/contours.ts';
import { PROOF_WIDTH, PROOF_HEIGHT, PROOF_SAMPLE_RATE, createProofScene, evaluateProof, proofAngle, proofFrames } from './scene.ts';

export interface Comparison {
  readonly label: string;
  readonly coverageError: number;
  readonly interiorColorErrors: number;
  readonly opaquePixels: number;
}
export interface FidelityReport {
  readonly passed: boolean;
  readonly browser: string;
  readonly renderer: string;
  readonly width: number;
  readonly height: number;
  readonly coverageTolerance: number;
  readonly maxCoverageError: number;
  readonly animationMaxPointError: number;
  readonly holeChecks: number;
  readonly comparisons: readonly Comparison[];
}

/** Rasterize independent SVG documents via the browser, never through our tessellator. */
async function rasterSvg(svg: string, scale: number): Promise<Uint8ClampedArray> {
  const url = URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = PROOF_WIDTH*scale; canvas.height = PROOF_HEIGHT*scale;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is unavailable for SVG fidelity checks');
    context.drawImage(image,0,0,canvas.width,canvas.height);
    return context.getImageData(0,0,canvas.width,canvas.height).data;
  } finally { URL.revokeObjectURL(url); }
}

/** Coverage-normalized alpha error avoids a mostly-empty viewport hiding a missing shape.
 * Opaque interiors also compare RGB; edge AA coverage can differ between rasterizers. */
function compare(label: string, a: Uint8Array | Uint8ClampedArray, b: Uint8Array | Uint8ClampedArray): Comparison {
  if (a.length !== b.length) throw new Error('Framebuffer sizes differ');
  let error = 0, union = 0, interiorColorErrors = 0, opaquePixels = 0;
  for (let i = 0;i < a.length;i += 4) {
    const aa = a[i+3]!, ba = b[i+3]!;
    error += Math.abs(aa-ba); union += Math.max(aa,ba);
    if (aa === 255 && ba === 255) {
      opaquePixels++;
      if (Math.max(Math.abs(a[i]!-b[i]!),Math.abs(a[i+1]!-b[i+1]!),Math.abs(a[i+2]!-b[i+2]!)) > 2) interiorColorErrors++;
    }
  }
  return {label,coverageError:union ? error/union : 1,interiorColorErrors,opaquePixels};
}

async function sourceReference(): Promise<string> {
  // Read only our known fixture files. This is a comparison adapter, NOT an importer.
  const [hole,arm] = await Promise.all(['nested-hole','stroked-arm'].map(async name => {
    const response = await fetch('/fixtures/'+name+'.svg');
    if (!response.ok) throw new Error('Cannot load source fixture '+name);
    const doc = new DOMParser().parseFromString(await response.text(),'image/svg+xml');
    if (doc.querySelector('parsererror')) throw new Error('Invalid source SVG fixture');
    return doc.documentElement;
  }));
  arm!.querySelector('#reference-bones')!.remove();
  hole!.setAttribute('width','240'); hole!.setAttribute('height','180');
  hole!.setAttribute('y','120');
  arm!.setAttribute('x','250'); arm!.setAttribute('y','100');
  arm!.setAttribute('width','260'); arm!.setAttribute('height','160');
  const xml = new XMLSerializer();
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+PROOF_WIDTH+'" height="'+PROOF_HEIGHT+'" viewBox="0 0 '+PROOF_WIDTH+' '+PROOF_HEIGHT+'">'
    + xml.serializeToString(hole!) + xml.serializeToString(arm!) + '</svg>';
}

function checkHole(shapes: readonly EvaluatedShape[], pixels: Uint8Array | Uint8ClampedArray, scale: number): void {
  const [outer,hole] = shapes[0]!.contours;
  const p = interiorPoint(hole!);
  if (!containsPoint(outer!,p) || !containsPoint(hole!,p)) throw new Error('Hole probe escaped its contours');
  if (p.x < 0 || p.y < 0 || p.x >= PROOF_WIDTH || p.y >= PROOF_HEIGHT) throw new Error('Hole probe is outside the framebuffer');
  const index = (Math.floor(p.y*scale)*PROOF_WIDTH*scale+Math.floor(p.x*scale))*4+3;
  if (pixels[index] !== 0) throw new Error('A renderer filled the hole');
}

export async function runFidelityChecks(): Promise<FidelityReport> {
  const canvas = document.createElement('canvas');
  const renderer = new ContourRenderer(canvas);
  const gl = canvas.getContext('webgl')!;
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const rendererName = String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  const coverageTolerance = 0.025;
  const comparisons: Comparison[] = [];
  let holeChecks = 0, animationMaxPointError = 0;
  try {
    const source = await sourceReference();
    for (const quality of ['draft','fine'] as const) {
      const scene = createProofScene(quality);
      for (const scale of [1,3]) {
        for (const angle of [0,45,90,100]) {
          const shapes = evaluateProof(scene,angle);
          renderer.draw(shapes,PROOF_WIDTH,PROOF_HEIGHT,scale);
          const pixels = renderer.pixels();
          const svg = await rasterSvg(svgFrame(shapes,PROOF_WIDTH,PROOF_HEIGHT),scale);
          comparisons.push(compare(quality+' / '+angle+'° / '+scale+'× WebGL↔SVG',pixels,svg));
          checkHole(shapes,pixels,scale); checkHole(shapes,svg,scale); holeChecks += 2;
          if (angle === 0) comparisons.push(compare(quality+' / rest / '+scale+'× source↔contours',
            await rasterSvg(source,scale),svg));
        }
      }
      // Test half-way between samples near maximum acceleration, not only baked sample points.
      const frames = proofFrames(scene);
      const t = 0.5/PROOF_SAMPLE_RATE;
      const exact = evaluateProof(scene,proofAngle(t));
      const interpolated = frames[0]!.map((shape,s) => ({...shape,contours:shape.contours.map((ring,r) =>
        ring.map((point,p) => {
          const next = frames[1]![s]!.contours[r]![p]!;
          const value = {x:(point.x+next.x)/2,y:(point.y+next.y)/2};
          const reference = exact[s]!.contours[r]![p]!;
          animationMaxPointError = Math.max(animationMaxPointError,Math.hypot(value.x-reference.x,value.y-reference.y));
          return value;
        }))}));
      comparisons.push(compare(quality+' / half-sample / 3× baked↔evaluated',
        await rasterSvg(svgFrame(interpolated,PROOF_WIDTH,PROOF_HEIGHT),3),
        await rasterSvg(svgFrame(exact,PROOF_WIDTH,PROOF_HEIGHT),3)));
    }
    const maxCoverageError = Math.max(...comparisons.map(c => c.coverageError));
    return {passed:comparisons.every(c => c.coverageError <= coverageTolerance && c.interiorColorErrors === 0 && c.opaquePixels > 1000)
      && animationMaxPointError < 0.15,holeChecks,browser:navigator.userAgent,renderer:rendererName,
      width:PROOF_WIDTH,height:PROOF_HEIGHT,coverageTolerance,maxCoverageError,animationMaxPointError,comparisons};
  } finally { renderer.destroy(); }
}
