import { ContourRenderer } from '../render/webgl.ts';
import { animatedSvg, svgFrame } from '../geometry/svg.ts';
import { PROOF_WIDTH, PROOF_HEIGHT, createProofScene, evaluateProof, proofAngle, proofFrames } from './scene.ts';
import type { Quality } from './scene.ts';
import { runFidelityChecks } from './verify.ts';

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error('Missing proof control '+id);
  return value as T;
}
const status = element('status');
const bend = element<HTMLInputElement>('bend');
const quality = element<HTMLSelectElement>('quality');
const scale = element<HTMLSelectElement>('scale');
const play = element<HTMLButtonElement>('play');
const verify = element<HTMLButtonElement>('verify');
const results = element('results');
let renderer: ContourRenderer | undefined;
let motionUrl: string | undefined;
let animation = 0;
let start = 0;
let scene = createProofScene('fine');

function showError(error: unknown): void {
  status.textContent = 'Proof error: '+(error instanceof Error ? error.message : String(error));
}
function stop(): void {
  cancelAnimationFrame(animation); animation = 0;
  play.textContent = 'Play motion';
}
function render(angle: number): void {
  const shapes = evaluateProof(scene,angle);
  renderer!.draw(shapes,PROOF_WIDTH,PROOF_HEIGHT,Number(scale.value));
  const svg = svgFrame(shapes,PROOF_WIDTH,PROOF_HEIGHT);
  const url = 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
  element<HTMLImageElement>('svg-frame').src = url;
  element<HTMLAnchorElement>('download-frame').href = url;
  element('angle-value').textContent = Math.round(angle)+'°';
  status.textContent = 'Shared geometry · '+shapes.reduce((sum,s) => sum+s.contours.reduce((n,r) => n+r.length,0),0)
    +' contour samples · '+Math.round(angle)+'° bend · '+scale.value+'× raster';
}
function prepareMotion(): void {
  const svg = animatedSvg(proofFrames(scene),PROOF_WIDTH,PROOF_HEIGHT,2);
  const previous = motionUrl;
  motionUrl = URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));
  element<HTMLAnchorElement>('download-motion').href = motionUrl;
  element<HTMLAnchorElement>('open-motion').href = motionUrl;
  element<HTMLImageElement>('svg-motion').src = motionUrl;
  if (previous) URL.revokeObjectURL(previous);
}
function tick(timestamp: number): void {
  try {
    const angle = proofAngle((timestamp-start)/1000);
    bend.value = String(angle);
    render(angle);
    animation = requestAnimationFrame(tick);
  } catch (error) { stop(); showError(error); }
}
try {
  renderer = new ContourRenderer(element<HTMLCanvasElement>('webgl'));
  render(0); prepareMotion();
  bend.addEventListener('input',() => { stop(); try { render(Number(bend.value)); } catch(error) { showError(error); } });
  quality.addEventListener('change',() => {
    stop();
    try { scene = createProofScene(quality.value as Quality); render(Number(bend.value)); prepareMotion(); }
    catch(error) { showError(error); }
  });
  scale.addEventListener('change',() => { try { render(Number(bend.value)); } catch(error) { showError(error); } });
  play.addEventListener('click',() => {
    if (animation) stop();
    else { start = performance.now(); play.textContent = 'Pause motion'; animation = requestAnimationFrame(tick); }
  });
  verify.addEventListener('click',async () => {
    stop(); verify.disabled = true; results.textContent = 'Measuring independent rasterizers…';
    delete results.dataset.passed;
    try {
      const report = await runFidelityChecks();
      results.textContent = JSON.stringify(report,null,2);
      results.dataset.passed = String(report.passed);
      status.textContent = report.passed ? 'Fidelity checks passed. Results recorded below.' : 'Fidelity checks failed. See measured results below.';
    } catch(error) { showError(error); results.textContent = String(error); results.dataset.passed = 'false'; }
    finally { verify.disabled = false; }
  });
} catch(error) { showError(error); play.disabled = true; verify.disabled = true; }
window.addEventListener('pagehide',() => {
  stop(); renderer?.destroy(); if (motionUrl) URL.revokeObjectURL(motionUrl);
});
