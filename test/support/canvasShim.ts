/**
 * The smallest canvas surface `src/core/export/zip.ts` actually uses.
 *
 * `exportArchive` is browser code — canvases in, PNG `Blob` out — and the point
 * of installing a shim instead of stubbing the exporter is that the *real*
 * exporter runs and the bytes the assertions read are the bytes a user would
 * get. PNGs are genuinely encoded here.
 *
 * `test/manifest.test.ts` carries its own copy of this shim for its hand-built
 * sprites; this one exists because a support module cannot be imported out of a
 * test file. If the two ever need to diverge, that is a signal the exporter's
 * canvas surface grew and both should be looked at.
 */
import type { PixelBuffer } from '../../src/core/imageOps';
import { encodePng } from './png';

class ShimImageData {
  constructor(
    readonly data: Uint8ClampedArray,
    readonly width: number,
    readonly height: number,
  ) {}
}

class ShimContext {
  imageSmoothingEnabled = true;
  constructor(private readonly canvas: ShimCanvas) {}

  getImageData(x: number, y: number, width: number, height: number): ShimImageData {
    const out = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const from = ((y + row) * this.canvas.width + x) * 4;
      out.set(this.canvas.pixels.subarray(from, from + width * 4), row * width * 4);
    }
    return new ShimImageData(out, width, height);
  }

  createImageData(width: number, height: number): ShimImageData {
    return new ShimImageData(new Uint8ClampedArray(width * height * 4), width, height);
  }

  putImageData(image: ShimImageData, dx: number, dy: number): void {
    for (let row = 0; row < image.height; row++) {
      const to = ((dy + row) * this.canvas.width + dx) * 4;
      this.canvas.pixels.set(
        image.data.subarray(row * image.width * 4, (row + 1) * image.width * 4),
        to,
      );
    }
  }

  /** Nearest-neighbour blit — the only sampling the exporter ever asks for. */
  drawImage(source: ShimCanvas, dx: number, dy: number, dw: number, dh: number): void {
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(source.height - 1, Math.floor((y * source.height) / dh));
      for (let x = 0; x < dw; x++) {
        const sx = Math.min(source.width - 1, Math.floor((x * source.width) / dw));
        const from = (sy * source.width + sx) * 4;
        const to = ((dy + y) * this.canvas.width + dx + x) * 4;
        this.canvas.pixels.set(source.pixels.subarray(from, from + 4), to);
      }
    }
  }
}

export class ShimCanvas {
  width = 0;
  height = 0;
  private buffer = new Uint8ClampedArray(0);

  get pixels(): Uint8ClampedArray {
    const needed = this.width * this.height * 4;
    if (this.buffer.length !== needed) this.buffer = new Uint8ClampedArray(needed);
    return this.buffer;
  }

  getContext(kind: '2d'): ShimContext | null {
    return kind === '2d' ? new ShimContext(this) : null;
  }

  toBlob(callback: (blob: Blob | null) => void, type: string): void {
    // Copied into a plain Uint8Array: a node Buffer may sit on a SharedArrayBuffer
    // as far as the type system is concerned, which `BlobPart` does not accept.
    const png = new Uint8Array(encodePng(this.width, this.height, this.pixels));
    callback(new Blob([png], { type }));
  }
}

function defineGlobal(name: string, value: unknown): void {
  (globalThis as unknown as Record<string, unknown>)[name] = value;
}

/** Install the shim. Call from `beforeAll`, before the exporter is reached. */
export function installCanvasShim(): void {
  defineGlobal('HTMLCanvasElement', ShimCanvas);
  defineGlobal('ImageData', ShimImageData);
  defineGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`shim only makes canvases, not <${tag}>`);
      return new ShimCanvas();
    },
  });
}

/**
 * The same canvas, typed as the `ImageBitmapSource` a `SpriteAlternative`
 * carries. The cast is the shim's whole premise and lives here rather than at
 * every call site: with `installCanvasShim()` in force, `HTMLCanvasElement` *is*
 * `ShimCanvas`, so `zip.ts`'s `source instanceof HTMLCanvasElement` holds and
 * the exporter takes the fast path it takes in the browser.
 */
export function shimBitmap(buffer: PixelBuffer): ImageBitmapSource {
  return canvasFromPixels(buffer) as unknown as ImageBitmapSource;
}

/** A shim canvas holding a decoded or cropped buffer, ready to be exported. */
export function canvasFromPixels(buffer: PixelBuffer): ShimCanvas {
  const canvas = new ShimCanvas();
  canvas.width = buffer.width;
  canvas.height = buffer.height;
  canvas.pixels.set(buffer.data);
  return canvas;
}
