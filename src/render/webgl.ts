import earcut from 'earcut';
import type { EvaluatedShape } from '../geometry/contours.ts';

const VERTEX_SHADER = `
attribute vec2 aPosition;
uniform vec2 uSize;
void main() {
  vec2 position = aPosition / uSize;
  gl_Position = vec4(position.x * 2.0 - 1.0, 1.0 - position.y * 2.0, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision mediump float;
uniform vec3 uFill;
void main() {
  gl_FragColor = vec4(uFill, 1.0);
}`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('WebGL could not allocate a contour shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'No shader compiler log';
    gl.deleteShader(shader);
    throw new Error(`WebGL contour shader compilation failed: ${log}`);
  }
  return shader;
}

/** Renders already-evaluated, y-down contours; no deformation is performed here. */
export class ContourRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGLRenderingContext;
  private readonly program: WebGLProgram;
  private readonly buffer: WebGLBuffer;
  private readonly position: number;
  private readonly size: WebGLUniformLocation;
  private readonly fill: WebGLUniformLocation;
  private readonly coordinates: number[] = [];
  private readonly holes: number[] = [];
  private vertices = new Float32Array(0);
  private destroyed = false;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('WebGL 1 is unavailable for the contour renderer');
    if (gl.isContextLost()) throw new Error('WebGL contour renderer context is lost');
    this.canvas = canvas;
    this.gl = gl;

    let vertex: WebGLShader | null = null;
    let fragment: WebGLShader | null = null;
    let program: WebGLProgram | null = null;
    let buffer: WebGLBuffer | null = null;
    try {
      vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
      fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
      program = gl.createProgram();
      if (!program) throw new Error('WebGL could not allocate the contour program');
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`WebGL contour program linking failed: ${gl.getProgramInfoLog(program) || 'No linker log'}`);
      }
      const position = gl.getAttribLocation(program, 'aPosition');
      const size = gl.getUniformLocation(program, 'uSize');
      const fill = gl.getUniformLocation(program, 'uFill');
      if (position < 0 || size === null || fill === null) {
        throw new Error('WebGL contour program is missing a required attribute or uniform');
      }
      buffer = gl.createBuffer();
      if (!buffer) throw new Error('WebGL could not allocate the contour vertex buffer');
      this.program = program;
      this.buffer = buffer;
      this.position = position;
      this.size = size;
      this.fill = fill;
    } catch (error) {
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
      throw error;
    } finally {
      if (vertex) gl.deleteShader(vertex);
      if (fragment) gl.deleteShader(fragment);
    }
  }

  draw(shapes: readonly EvaluatedShape[], width: number, height: number, scale: number): void {
    this.requireContext();
    const pixelWidth = Math.round(width * scale);
    const pixelHeight = Math.round(height * scale);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0 ||
        !Number.isFinite(scale) || scale <= 0 || !Number.isSafeInteger(pixelWidth) || pixelWidth < 1 ||
        !Number.isSafeInteger(pixelHeight) || pixelHeight < 1) {
      throw new Error('Contour rendering requires positive finite dimensions and a nonempty scaled framebuffer');
    }
    if (this.canvas.width !== pixelWidth) this.canvas.width = pixelWidth;
    if (this.canvas.height !== pixelHeight) this.canvas.height = pixelHeight;

    const gl = this.gl;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DITHER);
    gl.colorMask(true, true, true, true);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    // Opaque fills plus multisample coverage produce premultiplied edge pixels.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.program);
    gl.uniform2f(this.size, width, height);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.enableVertexAttribArray(this.position);
    gl.vertexAttribPointer(this.position, 2, gl.FLOAT, false, 0, 0);

    for (const shape of shapes) {
      if (!shape.contours[0] || shape.contours[0].length < 3) continue;
      this.coordinates.length = 0;
      this.holes.length = 0;
      for (let ring = 0; ring < shape.contours.length; ring++) {
        const contour = shape.contours[ring]!;
        if (contour.length < 3) continue;
        if (ring > 0) this.holes.push(this.coordinates.length / 2);
        for (const point of contour) this.coordinates.push(point.x, point.y);
      }
      // Re-triangulate the evaluated pose: a rest-pose diagonal can leave a bent contour.
      const indices = earcut(this.coordinates, this.holes, 2);
      const floatCount = indices.length * 2;
      if (floatCount === 0) continue;
      if (this.vertices.length < floatCount) {
        this.vertices = new Float32Array(Math.max(floatCount, this.vertices.length * 2, 256));
        gl.bufferData(gl.ARRAY_BUFFER, this.vertices.byteLength, gl.DYNAMIC_DRAW);
      }
      // Expanded vertices avoid WebGL 1's 16-bit index limit without triangle objects.
      for (let i = 0; i < indices.length; i++) {
        const coordinate = indices[i]! * 2;
        this.vertices[i * 2] = this.coordinates[coordinate]!;
        this.vertices[i * 2 + 1] = this.coordinates[coordinate + 1]!;
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertices.subarray(0, floatCount));
      const color = Number.parseInt(shape.fill.slice(1), 16);
      gl.uniform3f(this.fill, ((color >>> 16) & 255) / 255, ((color >>> 8) & 255) / 255, (color & 255) / 255);
      gl.drawArrays(gl.TRIANGLES, 0, indices.length);
    }
  }

  /** Top-left row first; RGBA bytes retain the framebuffer's premultiplied alpha. */
  pixels(): Uint8Array {
    this.requireContext();
    const gl = this.gl;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const stride = width * 4;
    for (let top = 0, bottom = (height - 1) * stride; top < bottom; top += stride, bottom -= stride) {
      for (let column = 0; column < stride; column++) {
        const value = pixels[top + column]!;
        pixels[top + column] = pixels[bottom + column]!;
        pixels[bottom + column] = value;
      }
    }
    return pixels;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.gl.deleteBuffer(this.buffer);
    this.gl.deleteProgram(this.program);
    this.coordinates.length = 0;
    this.holes.length = 0;
    this.vertices = new Float32Array(0);
    this.destroyed = true;
  }

  private requireContext(): void {
    if (this.destroyed) throw new Error('Contour renderer has been destroyed');
    if (this.gl.isContextLost()) throw new Error('WebGL contour renderer context is lost');
  }
}
