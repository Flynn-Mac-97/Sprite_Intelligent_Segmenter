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
const WEIGHT_LABEL = 0.7;
const WEIGHT_MERGE = 0.07;

/** Boxes per band in the merge passes — rectangles, not pixels. */
const MERGE_BAND = 1024;

/** Regions minted per band. A UUID is ~1 µs, so this is well under a slice. */
const REGION_BAND = 512;

/**
 * Cells one box may register in before it is treated as oversized and compared
 * linearly instead. Without this a box grown to cover the sheet would be
 * inserted into every cell of the grid.
 */
const MAX_CELLS_PER_BOX = 1024;

/** Grid keys are `cy * CELL_STRIDE + cx`; both stay well inside this. */
const CELL_STRIDE = 0x10000;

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
 * Every step is banded and cancellable, including the ones that work on
 * rectangles rather than pixels. "A handful of rectangles" was an assumption,
 * not a bound: a noisy sheet can produce tens of thousands of components, and
 * at that size the merge and the region minting are the slowest things here.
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
  const mergeStart = WEIGHT_MASK + WEIGHT_LABEL;
  if (options.mergeGap > 0 && boxes.length > 1) {
    boxes = await mergeNearby(
      boxes,
      options.mergeGap,
      subContext(context, mergeStart, mergeStart + WEIGHT_MERGE),
    );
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

  // ── 7. Mint regions ──────────────────────────────────────────────────
  // Banded: `crypto.randomUUID` costs roughly a microsecond, which is nothing
  // for 256 frames and ~40 ms of unbroken main-thread work for 42 000.
  const regions: SpriteRegion[] = new Array<SpriteRegion>(boxes.length);
  await runInBands(boxes.length, REGION_BAND, subContext(context, mergeStart + WEIGHT_MERGE, 1), (from, to) => {
    for (let index = from; index < to; index++) {
      const box = boxes[index];
      if (!box) continue;
      regions[index] = {
        id: createRegionId(index),
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        pixelCount: box.pixelCount,
        origin: 'detected' as const,
      };
    }
  });

  context?.onProgress?.(1);
  return regions;
}

/** True when `a` expanded by `gap` still reaches `b`. Symmetric in a and b. */
function withinGap(a: Box, b: Box, gap: number): boolean {
  return (
    a.x - gap <= b.x + b.width &&
    a.x + a.width + gap >= b.x &&
    a.y - gap <= b.y + b.height &&
    a.y + a.height + gap >= b.y
  );
}

/**
 * Merge boxes whose gap-expanded bounds reach each other, repeating until no
 * merge is left to make.
 *
 * The legacy sweep compared every surviving box against every other and
 * repeated that until a sweep changed nothing — O(n²) per sweep. That is free
 * on a sheet of 256 frames and ruinous on one of 42 000, where it was measured
 * at 4 s inside this function with a 3.5 s gap between progress ticks. The
 * reference fixture spaces its frames "well outside any sane merge gap", so the
 * benchmark never entered the loop that mattered.
 *
 * Boxes are bucketed into a uniform grid instead, so each is only tested
 * against boxes sharing one of its cells. The result is unchanged: a union is
 * never smaller than its parts, so merging is monotone and the fixed point is
 * independent of the order pairs are visited.
 */
async function mergeNearby(boxes: Box[], gap: number, context?: PassContext): Promise<Box[]> {
  let rects = boxes;
  // Every sweep that changes anything strictly reduces the count, so this
  // terminates in at most `boxes.length` sweeps and in practice one or two.
  // Each sweep is given half the progress that is left, which keeps the ratio
  // monotonic without needing to know the sweep count up front.
  let start = 0;
  for (;;) {
    const end = start + (1 - start) / 2;
    const merged = await mergeSweep(rects, gap, subContext(context, start, end));
    start = end;
    if (merged.length === rects.length) {
      context?.onProgress?.(1);
      return merged;
    }
    rects = merged;
  }
}

/** One grid-indexed pass: union everything that touches, then rebuild boxes. */
async function mergeSweep(rects: Box[], gap: number, context?: PassContext): Promise<Box[]> {
  // Cell size follows the boxes actually present, so buckets stay near-empty
  // whatever scale the sheet is drawn at.
  let extent = 0;
  for (const rect of rects) extent += Math.max(rect.width, rect.height);
  const cellSize = Math.max(1, Math.round(extent / rects.length) + gap * 2);

  const buckets = new Map<number, number[]>();
  // A box covering a large part of the sheet would otherwise be registered in
  // every cell it spans. Those few are compared against everything instead.
  const oversized: number[] = [];
  const parent = new Int32Array(rects.length);
  for (let i = 0; i < rects.length; i++) parent[i] = i;

  const find = (start: number): number => {
    let node = start;
    while ((parent[node] ?? node) !== node) {
      const grand = parent[parent[node] ?? node] ?? node;
      parent[node] = grand;
      node = grand;
    }
    return node;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  const cellsOf = (rect: Box) => ({
    x0: Math.max(0, Math.floor((rect.x - gap) / cellSize)),
    y0: Math.max(0, Math.floor((rect.y - gap) / cellSize)),
    x1: Math.max(0, Math.floor((rect.x + rect.width + gap) / cellSize)),
    y1: Math.max(0, Math.floor((rect.y + rect.height + gap) / cellSize)),
  });

  // ── Index ───────────────────────────────────────────────────────────
  await runInBands(rects.length, MERGE_BAND, subContext(context, 0, 0.5), (from, to) => {
    for (let i = from; i < to; i++) {
      const rect = rects[i];
      if (!rect) continue;
      const { x0, y0, x1, y1 } = cellsOf(rect);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_BOX) {
        oversized.push(i);
        continue;
      }
      for (let cy = y0; cy <= y1; cy++) {
        for (let cx = x0; cx <= x1; cx++) {
          const key = cy * CELL_STRIDE + cx;
          const bucket = buckets.get(key);
          if (bucket) bucket.push(i);
          else buckets.set(key, [i]);
        }
      }
    }
  });

  // ── Union touching pairs ────────────────────────────────────────────
  await runInBands(rects.length, MERGE_BAND, subContext(context, 0.5, 1), (from, to) => {
    for (let i = from; i < to; i++) {
      const rect = rects[i];
      if (!rect) continue;

      // Oversized boxes sit in no bucket, so every box has to test them here.
      for (const j of oversized) {
        if (j === i) continue;
        const other = rects[j];
        if (other && withinGap(rect, other, gap)) union(i, j);
      }

      const { x0, y0, x1, y1 } = cellsOf(rect);
      // This box was never registered, so its cells hold nothing of its own.
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_BOX) continue;
      for (let cy = y0; cy <= y1; cy++) {
        for (let cx = x0; cx <= x1; cx++) {
          const bucket = buckets.get(cy * CELL_STRIDE + cx);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue; // each pair considered once
            const other = rects[j];
            if (other && withinGap(rect, other, gap)) union(i, j);
          }
        }
      }
    }
  });

  // ── Rebuild one box per group, in first-seen order ──────────────────
  const groupIndex = new Map<number, number>();
  const merged: Box[] = [];
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    if (!rect) continue;
    const root = find(i);
    const existingIndex = groupIndex.get(root);
    if (existingIndex === undefined) {
      groupIndex.set(root, merged.length);
      merged.push({ ...rect });
      continue;
    }
    const target = merged[existingIndex];
    if (!target) continue;
    const x1 = Math.min(target.x, rect.x);
    const y1 = Math.min(target.y, rect.y);
    const x2 = Math.max(target.x + target.width, rect.x + rect.width);
    const y2 = Math.max(target.y + target.height, rect.y + rect.height);
    target.x = x1;
    target.y = y1;
    target.width = x2 - x1;
    target.height = y2 - y1;
    target.pixelCount += rect.pixelCount;
  }

  return merged;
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
