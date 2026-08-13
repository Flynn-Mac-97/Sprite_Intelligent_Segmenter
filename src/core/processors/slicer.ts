import type { SpriteRegion } from '../contracts';
import {
  type PassContext,
  type PixelBuffer,
  DEFAULT_SLICE_MS,
  bandIndices,
  bandRows,
  nowMs,
  runInBands,
  subContext,
  throwIfCancelled,
  warmBuffer,
  yieldToHost,
} from '../imageOps';

export interface SliceOptions {
  /** Minimum opaque-pixel area for a component to count as a sprite. */
  minSpriteSize: number;
  /** Merge components whose bounding boxes are within this many pixels. */
  mergeGap: number;
  /** Extra pixels around each sprite bounding box. */
  padding: number;
  /** Alpha above which a pixel counts as opaque. */
  alphaThreshold?: number;
}

/** Bounding box under construction — the contract fields are added at the end. */
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  pixelCount: number;
}

// Sub-pass weights inside one `sliceSprites` call; they sum to 1.
const WEIGHT_MASK = 0.2;
const WEIGHT_LABEL = 0.8;

/**
 * Slices a buffer (post background removal) into individual sprite regions
 * using BFS connected-component labelling.
 *
 * Steps:
 *  1. Build opaque-pixel mask (alpha > threshold)
 *  2. Walk connected components (4-connected BFS), accumulating bounds
 *  3. Filter components smaller than minSize
 *  4. Merge component bounding boxes that are within mergeGap pixels
 *  5. Add padding and clamp to image bounds
 *  6. Sort top-left → bottom-right
 *
 * The legacy version wrote a `Uint32Array` label per pixel and then made a
 * second full-image pass to turn labels into bounding boxes. Clearing the mask
 * as pixels are enqueued marks them visited just as well, so the bounds can be
 * accumulated inside the walk: one less full pass, and 67 MB less to allocate
 * and fault in on a 4096² sheet. Components are still discovered in scan order,
 * so the merge and sort below see them in the same order as before.
 *
 * Chunked: steps 1–2 walk the image in bands and check `context.signal`
 * between them. Steps 3–6 work on a handful of rectangles, not pixels.
 */
export async function sliceSprites(
  image: PixelBuffer,
  options: SliceOptions,
  context?: PassContext,
): Promise<SpriteRegion[]> {
  const { data, width, height } = image;
  const pixelCount = width * height;
  if (pixelCount === 0) return [];

  const alphaThreshold = options.alphaThreshold ?? 10;

  // ── 1. Opaque mask ────────────────────────────────────────────────────
  const mask = new Uint8Array(pixelCount);
  let opaqueCount = 0;
  await runInBands(
    height,
    bandRows(width, context),
    subContext(context, 0, WEIGHT_MASK),
    (fromRow, toRow) => {
      for (let i = fromRow * width; i < toRow * width; i++) {
        const opaque = (data[i * 4 + 3] ?? 0) > alphaThreshold ? 1 : 0;
        mask[i] = opaque;
        opaqueCount += opaque;
      }
    },
  );

  // ── 2. Walk components, accumulating bounds ──────────────────────────
  // The queue only ever holds one component at a time, so the opaque-pixel
  // count is an exact upper bound — and a far smaller one than the legacy
  // `pixelCount` sizing on any sheet that is mostly background.
  await yieldToHost();
  const queue = new Int32Array(opaqueCount + 1);

  const labelContext = subContext(context, WEIGHT_MASK, WEIGHT_MASK + WEIGHT_LABEL);
  const band = bandIndices(context);
  const sliceMs = context?.sliceMs ?? DEFAULT_SLICE_MS;
  let sliceStart = nowMs();
  let steps = 0;
  let visited = 0;
  let boxes: Box[] = [];

  for (let startIdx = 0; startIdx < pixelCount; startIdx++) {
    if (steps >= band) {
      steps = 0;
      throwIfCancelled(context);
      // `startIdx` and `visited` both only grow; the max of the two keeps
      // progress moving even while one huge component is being walked.
      labelContext?.onProgress?.(Math.min(1, Math.max(startIdx, visited) / pixelCount));
      if (nowMs() - sliceStart >= sliceMs) {
        await yieldToHost();
        sliceStart = nowMs();
      }
    }
    steps++;

    if (!mask[startIdx]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    mask[startIdx] = 0; // enqueued counts as visited

    const startX = startIdx % width;
    let x1 = startX;
    let y1 = (startIdx - startX) / width;
    let x2 = startX;
    let y2 = y1;
    let count = 0;

    while (head < tail) {
      if (steps >= band) {
        steps = 0;
        throwIfCancelled(context);
        labelContext?.onProgress?.(Math.min(1, Math.max(startIdx, visited) / pixelCount));
        if (nowMs() - sliceStart >= sliceMs) {
          await yieldToHost();
          sliceStart = nowMs();
        }
      }
      steps++;

      const idx = queue[head++] ?? 0;
      visited++;
      count++;
      const x = idx % width;
      const y = (idx - x) / width;

      if (x < x1) x1 = x;
      if (y < y1) y1 = y;
      if (x > x2) x2 = x;
      if (y > y2) y2 = y;

      if (x > 0 && mask[idx - 1]) {
        mask[idx - 1] = 0;
        queue[tail++] = idx - 1;
      }
      if (x < width - 1 && mask[idx + 1]) {
        mask[idx + 1] = 0;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && mask[idx - width]) {
        mask[idx - width] = 0;
        queue[tail++] = idx - width;
      }
      if (y < height - 1 && mask[idx + width]) {
        mask[idx + width] = 0;
        queue[tail++] = idx + width;
      }
    }

    // Filter small components
    if (count < options.minSpriteSize) continue;
    boxes.push({ x: x1, y: y1, width: x2 - x1 + 1, height: y2 - y1 + 1, pixelCount: count });
  }
  labelContext?.onProgress?.(1);

  // ── 4. Merge nearby bounding boxes ───────────────────────────────────
  if (options.mergeGap > 0 && boxes.length > 1) {
    boxes = mergeOverlapping(boxes, options.mergeGap);
  }

  // ── 5. Add padding, clamp to image bounds ────────────────────────────
  const padding = options.padding;
  boxes = boxes.map((r) => ({
    x: Math.max(0, r.x - padding),
    y: Math.max(0, r.y - padding),
    width: Math.min(width - Math.max(0, r.x - padding), r.width + padding * 2),
    height: Math.min(height - Math.max(0, r.y - padding), r.height + padding * 2),
    pixelCount: r.pixelCount,
  }));

  // ── 6. Sort left→right, top→bottom ───────────────────────────────────
  boxes.sort((a, b) => {
    const rowDiff = a.y - b.y;
    // Treat sprites within the same "row band" as the same row
    const rowTolerance = Math.min(a.height, b.height) * 0.5;
    if (Math.abs(rowDiff) < rowTolerance) return a.x - b.x;
    return rowDiff;
  });

  context?.onProgress?.(1);

  return boxes.map((box, index) => ({
    id: createRegionId(index),
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    pixelCount: box.pixelCount,
    origin: 'detected' as const,
  }));
}

/** Expand bounding boxes by gap, merge all that overlap, repeat until stable. */
function mergeOverlapping(boxes: Box[], gap: number): Box[] {
  let changed = true;
  let rects = boxes.slice();

  while (changed) {
    changed = false;
    const next: Box[] = [];
    const used = new Uint8Array(rects.length);

    for (let i = 0; i < rects.length; i++) {
      if (used[i]) continue;
      let r = rects[i];
      if (!r) continue;

      for (let j = i + 1; j < rects.length; j++) {
        if (used[j]) continue;
        const s = rects[j];
        if (!s) continue;

        // Expand both by gap and check overlap
        if (
          r.x - gap <= s.x + s.width &&
          r.x + r.width + gap >= s.x &&
          r.y - gap <= s.y + s.height &&
          r.y + r.height + gap >= s.y
        ) {
          const x1 = Math.min(r.x, s.x);
          const y1 = Math.min(r.y, s.y);
          const x2 = Math.max(r.x + r.width, s.x + s.width);
          const y2 = Math.max(r.y + r.height, s.y + s.height);
          r = {
            x: x1,
            y: y1,
            width: x2 - x1,
            height: y2 - y1,
            pixelCount: r.pixelCount + s.pixelCount,
          };
          used[j] = 1;
          changed = true;
        }
      }

      next.push(r);
    }

    rects = next;
  }

  return rects;
}

/**
 * Detect whether the sprite set is likely a uniform grid (equal-sized frames).
 * Returns true if coefficient-of-variation for widths and heights is < 10%.
 */
export function isUniformGrid(regions: { width: number; height: number }[]): boolean {
  if (regions.length < 2) return false;
  const ws = regions.map((r) => r.width);
  const hs = regions.map((r) => r.height);
  return cv(ws) < 0.1 && cv(hs) < 0.1;
}

function cv(vals: number[]): number {
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  if (mean === 0) return 0;
  const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
  return Math.sqrt(variance) / mean;
}

/** Region ids must survive edits and export, so they are unique, not positional. */
function createRegionId(index: number): string {
  const api = globalThis.crypto;
  if (api && typeof api.randomUUID === 'function') return api.randomUUID();
  return `region-${index}-${Math.random().toString(36).slice(2, 10)}`;
}
