/**
 * Pixel primitives shared by every chunked pipeline pass.
 *
 * Framework-free and DOM-free on purpose: everything above `readPixels` runs
 * unchanged in a Web Worker, on the main thread, and headless under vitest.
 * The canvas bridges at the bottom of the file are the only browser-only
 * exports and are never touched at module scope.
 *
 * TARGET.md outcome 2 is the reason the band helpers exist: on a 4096×4096
 * sheet no single task may exceed 50 ms, progress must fire at least every
 * 500 ms, and a cancel must take effect within 200 ms. A pass therefore walks
 * its rows (or queue entries) in bands, checks the cancel flag between them,
 * and hands the host event loop a turn once the current time slice is spent.
 */

// ── Buffers ───────────────────────────────────────────────────────────────

/**
 * Structural stand-in for `ImageData`. A real `ImageData` is assignable to it,
 * so browser code can pass one straight through, and node tests can build one
 * without a DOM.
 */
export interface PixelBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

/** Allocates a fully transparent RGBA buffer. */
export function createPixelBuffer(width: number, height: number): PixelBuffer {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
}

/** Copies a buffer, leaving the source untouched. */
export function clonePixelBuffer(source: PixelBuffer): PixelBuffer {
  return {
    data: new Uint8ClampedArray(source.data),
    width: source.width,
    height: source.height,
  };
}

/**
 * Copies a rectangle out of `source`. Pixels outside the source stay
 * transparent, so an over-sized rect is safe rather than an error.
 */
export function cropPixels(
  source: PixelBuffer,
  x: number,
  y: number,
  width: number,
  height: number,
): PixelBuffer {
  const out = createPixelBuffer(width, height);
  const left = Math.round(x);
  const top = Math.round(y);

  for (let dy = 0; dy < out.height; dy++) {
    const sy = top + dy;
    if (sy < 0 || sy >= source.height) continue;
    for (let dx = 0; dx < out.width; dx++) {
      const sx = left + dx;
      if (sx < 0 || sx >= source.width) continue;
      const si = (sy * source.width + sx) * 4;
      const di = (dy * out.width + dx) * 4;
      out.data[di] = source.data[si] ?? 0;
      out.data[di + 1] = source.data[si + 1] ?? 0;
      out.data[di + 2] = source.data[si + 2] ?? 0;
      out.data[di + 3] = source.data[si + 3] ?? 0;
    }
  }

  return out;
}

/**
 * Square-crop compositing used by `squareCropMode`.
 *
 * The square is centred on `region`, filled with the sampled background, and
 * painted with the *raw* colours masked by the cleaned alpha — so neighbouring
 * sprites are excluded without the flood fill touching the sprite's own
 * colours. This mirrors the legacy `destination-in` + `drawImage` composite in
 * plain pixel maths so it runs headless.
 */
export function squareCropPixels(
  raw: PixelBuffer,
  mask: PixelBuffer,
  region: { x: number; y: number; width: number; height: number },
  background: RgbColor,
): PixelBuffer {
  const side = Math.max(1, Math.max(region.width, region.height));
  const idealX = Math.round(region.x + region.width / 2 - side / 2);
  const idealY = Math.round(region.y + region.height / 2 - side / 2);
  const out = createPixelBuffer(side, side);

  // Background fill first — it also covers any part of the ideal square that
  // falls outside the source image.
  for (let i = 0; i < side * side; i++) {
    out.data[i * 4] = background.r;
    out.data[i * 4 + 1] = background.g;
    out.data[i * 4 + 2] = background.b;
    out.data[i * 4 + 3] = 255;
  }

  for (let dy = 0; dy < side; dy++) {
    const sy = idealY + dy;
    if (sy < 0 || sy >= raw.height) continue;
    for (let dx = 0; dx < side; dx++) {
      const sx = idealX + dx;
      if (sx < 0 || sx >= raw.width) continue;

      const si = (sy * raw.width + sx) * 4;
      const mi = (sy * mask.width + sx) * 4;
      // Source-over with the mask alpha folded into the raw alpha.
      const alpha = ((raw.data[si + 3] ?? 0) * (mask.data[mi + 3] ?? 0)) / 65025;
      if (alpha <= 0) continue;

      const di = (dy * side + dx) * 4;
      out.data[di] = Math.round((raw.data[si] ?? 0) * alpha + background.r * (1 - alpha));
      out.data[di + 1] = Math.round((raw.data[si + 1] ?? 0) * alpha + background.g * (1 - alpha));
      out.data[di + 2] = Math.round((raw.data[si + 2] ?? 0) * alpha + background.b * (1 - alpha));
      out.data[di + 3] = 255;
    }
  }

  return out;
}

// ── Cancellation ──────────────────────────────────────────────────────────

/** Cooperative cancel flag, flipped by whoever owns the job. */
export interface CancelSignal {
  readonly cancelled: boolean;
}

/** Thrown out of a chunked pass when its signal flips mid-run. */
export class CancelledError extends Error {
  constructor(message = 'Pipeline pass cancelled') {
    super(message);
    // Named for the DOM abort convention so callers can treat worker and
    // fetch-style cancellation identically.
    this.name = 'AbortError';
  }
}

/** True for anything that unwound because of a cancel. */
export function isCancelled(value: unknown): boolean {
  if (value instanceof CancelledError) return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { name?: unknown }).name === 'AbortError'
  );
}

// ── Chunked passes ────────────────────────────────────────────────────────

/**
 * Pixels handled between cancel checks, and the smallest unit of work a task
 * can contain. This is the floor on task length: a slice always overshoots by
 * whichever band crossed the line, and on the first run of a pass that band is
 * interpreted rather than JIT-compiled, so it can cost several times its warm
 * price. 8192 keeps even a cold band in single-digit milliseconds.
 */
export const DEFAULT_BAND_PIXELS = 1 << 13;

/**
 * Wall-clock budget spent before the pass hands the event loop a turn.
 *
 * The longest task a pass can produce is roughly this plus one band plus any GC
 * pause that lands inside it. TARGET.md allows 50 ms; the reference machine is
 * a 4-core laptop that may be half the speed of the box these numbers were
 * measured on, so the budget targets ~25 ms observed rather than ~50.
 */
export const DEFAULT_SLICE_MS = 6;

export interface PassContext {
  /** Checked between bands; when set the pass throws `CancelledError`. */
  signal?: CancelSignal;
  /** 0–1 progress within this pass, fired at least once per band. */
  onProgress?: (ratio: number) => void;
  /** Override for `DEFAULT_BAND_PIXELS`; tests use tiny values. */
  bandPixels?: number;
  /** Override for `DEFAULT_SLICE_MS`; 0 yields after every band. */
  sliceMs?: number;
}

export function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Hands the host event loop a turn so queued worker messages get delivered. */
export function yieldToHost(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

export function throwIfCancelled(context?: PassContext): void {
  if (context?.signal?.cancelled) throw new CancelledError();
}

/** Rows per band for an image of this width. */
export function bandRows(width: number, context?: PassContext): number {
  const budget = context?.bandPixels ?? DEFAULT_BAND_PIXELS;
  return Math.max(1, Math.floor(budget / Math.max(1, width)));
}

/** Queue entries or indices per band, when a pass has no natural row shape. */
export function bandIndices(context?: PassContext): number {
  return Math.max(1, Math.floor(context?.bandPixels ?? DEFAULT_BAND_PIXELS));
}

/**
 * Walks `[0, total)` in bands of `bandSize`, running `step(from, to)` on each,
 * reporting progress after every band and yielding once the time slice is up.
 * Throws `CancelledError` before starting a band whose signal has flipped.
 */
export async function runInBands(
  total: number,
  bandSize: number,
  context: PassContext | undefined,
  step: (from: number, to: number) => void,
): Promise<void> {
  const size = Math.max(1, Math.floor(bandSize));
  const sliceMs = context?.sliceMs ?? DEFAULT_SLICE_MS;
  let sliceStart = nowMs();

  for (let from = 0; from < total; from += size) {
    throwIfCancelled(context);
    const to = Math.min(total, from + size);
    step(from, to);
    context?.onProgress?.(to / total);
    if (nowMs() - sliceStart >= sliceMs) {
      await yieldToHost();
      sliceStart = nowMs();
    }
  }

  // An empty pass still has to land on 1 so the parent ratio stays monotonic.
  if (total <= 0) context?.onProgress?.(1);
}

/** Bytes per page — the granularity the OS faults memory in at. */
const PAGE_BYTES = 4096;

/**
 * Touches every page of a freshly allocated buffer, in bands.
 *
 * Allocating a 67 MB typed array is itself cheap (~0.5 ms): the engine hands
 * back lazily zeroed pages. The cost is the page fault on the *first write to
 * each page*, which otherwise all lands in whichever work slice happens to
 * reach the buffer first — around 6 ms of fault handling glued onto one task.
 * Writing a zero to each page here is a no-op on the contents and lets that
 * cost be spread across bands like any other pass.
 */
export async function warmBuffer(view: ArrayBufferView, context?: PassContext): Promise<void> {
  const buffer = view.buffer;
  if (!(buffer instanceof ArrayBuffer)) return;
  const bytes = new Uint8Array(buffer, view.byteOffset, view.byteLength);
  const pages = Math.ceil(bytes.length / PAGE_BYTES);
  // Progress is deliberately not forwarded: warming is a fraction of a pass and
  // has no meaningful ratio of its own. Cancellation and yielding still apply.
  const warmContext: PassContext = { sliceMs: context?.sliceMs ?? DEFAULT_SLICE_MS };
  if (context?.signal) warmContext.signal = context.signal;
  await runInBands(pages, 512, warmContext, (from, to) => {
    for (let page = from; page < to; page++) bytes[page * PAGE_BYTES] = 0;
  });
}

/**
 * Narrows a context onto the `[start, end)` slice of its parent ratio, so a
 * pass built from several sub-passes still reports one monotonic 0–1 ramp.
 */
export function subContext(
  context: PassContext | undefined,
  start: number,
  end: number,
): PassContext | undefined {
  if (!context) return undefined;
  const onProgress = context.onProgress;
  if (!onProgress) return context;
  const span = end - start;
  return {
    ...context,
    onProgress: (ratio: number) => {
      const clamped = ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
      onProgress(start + span * clamped);
    },
  };
}

// ── Canvas bridges (browser / worker only) ────────────────────────────────

/** Anything that hands back a 2D context: `HTMLCanvasElement` or `OffscreenCanvas`. */
export interface Canvas2DSource {
  width: number;
  height: number;
  getContext(contextId: '2d'):
    | { getImageData(sx: number, sy: number, sw: number, sh: number): ImageData }
    | null;
}

/** Reads a canvas into a `PixelBuffer` — the bridge for main-thread callers. */
export function pixelsFromCanvas(canvas: Canvas2DSource): PixelBuffer {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('2D context unavailable while reading canvas pixels.');
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  return { data: image.data, width: image.width, height: image.height };
}

/**
 * Rasterises an `ImageBitmap` into a `PixelBuffer`.
 *
 * `getImageData` on a 4096² sheet is a single ~100 ms task, so the read is
 * banded like every other pass. The `drawImage` that precedes it is GPU work
 * and stays well inside one frame.
 */
export async function pixelsFromBitmap(
  bitmap: ImageBitmap,
  context?: PassContext,
): Promise<PixelBuffer> {
  const width = bitmap.width;
  const height = bitmap.height;
  const canvas = new OffscreenCanvas(Math.max(1, width), Math.max(1, height));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable.');
  ctx.drawImage(bitmap, 0, 0);

  const out = createPixelBuffer(width, height);
  await runInBands(height, bandRows(width, context), context, (from, to) => {
    const band = ctx.getImageData(0, from, width, to - from);
    out.data.set(band.data, from * width * 4);
  });
  return out;
}

/** Turns a buffer into a transferable `ImageBitmap`. */
export function bitmapFromPixels(pixels: PixelBuffer): ImageBitmap {
  const width = Math.max(1, pixels.width);
  const height = Math.max(1, pixels.height);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable.');
  if (pixels.width > 0 && pixels.height > 0) {
    ctx.putImageData(new ImageData(toImageDataArray(pixels.data), pixels.width, pixels.height), 0, 0);
  }
  return canvas.transferToImageBitmap();
}

/**
 * `ImageData` only accepts a view over a plain `ArrayBuffer`. A view over a
 * `SharedArrayBuffer` is copied out; everything else is re-wrapped in place, so
 * the common path never duplicates the pixels.
 */
function toImageDataArray(data: Uint8ClampedArray): Uint8ClampedArray<ArrayBuffer> {
  const buffer = data.buffer;
  return buffer instanceof ArrayBuffer
    ? new Uint8ClampedArray(buffer, data.byteOffset, data.byteLength)
    : new Uint8ClampedArray(data);
}
