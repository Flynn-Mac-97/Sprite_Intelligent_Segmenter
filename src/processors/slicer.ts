import type { SpriteRegion } from '../types.js';

/**
 * Slices an ImageData (post background removal) into individual sprite regions
 * using BFS connected-component labelling.
 *
 * Steps:
 *  1. Build opaque-pixel mask (alpha > threshold)
 *  2. Label connected components (4-connected BFS)
 *  3. Filter components smaller than minSize
 *  4. Merge component bounding boxes that are within mergeGap pixels
 *  5. Add padding and clamp to image bounds
 *  6. Sort top-left → bottom-right
 */
export function sliceSprites(
  imageData: ImageData,
  minSize: number,
  mergeGap: number,
  padding: number,
  alphaThreshold = 10,
): SpriteRegion[] {
  const { data, width, height } = imageData;
  const pixelCount = width * height;

  // ── 1. Opaque mask ────────────────────────────────────────────────────
  const mask = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    mask[i] = (data[i * 4 + 3] ?? 0) > alphaThreshold ? 1 : 0;
  }

  // ── 2. Connected components (BFS) ────────────────────────────────────
  const labels = new Uint32Array(pixelCount);
  let nextLabel = 1;
  const queue = new Int32Array(pixelCount);

  for (let startIdx = 0; startIdx < pixelCount; startIdx++) {
    if (!mask[startIdx] || labels[startIdx]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    labels[startIdx] = nextLabel;

    while (head < tail) {
      const idx = queue[head++]!;
      const x = idx % width;
      const y = (idx - x) / width;

      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) {
        labels[idx - 1] = nextLabel;
        queue[tail++] = idx - 1;
      }
      if (x < width - 1 && mask[idx + 1] && !labels[idx + 1]) {
        labels[idx + 1] = nextLabel;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && mask[idx - width] && !labels[idx - width]) {
        labels[idx - width] = nextLabel;
        queue[tail++] = idx - width;
      }
      if (y < height - 1 && mask[idx + width] && !labels[idx + width]) {
        labels[idx + width] = nextLabel;
        queue[tail++] = idx + width;
      }
    }

    nextLabel++;
  }

  // ── 3. Gather bounding boxes per label ───────────────────────────────
  type Bounds = { x1: number; y1: number; x2: number; y2: number; count: number };
  const boundsMap = new Map<number, Bounds>();

  for (let idx = 0; idx < pixelCount; idx++) {
    const label = labels[idx];
    if (!label) continue;
    const x = idx % width;
    const y = (idx - x) / width;

    const existing = boundsMap.get(label);
    if (!existing) {
      boundsMap.set(label, { x1: x, y1: y, x2: x, y2: y, count: 1 });
    } else {
      if (x < existing.x1) existing.x1 = x;
      if (y < existing.y1) existing.y1 = y;
      if (x > existing.x2) existing.x2 = x;
      if (y > existing.y2) existing.y2 = y;
      existing.count++;
    }
  }

  // Filter small components
  let regions: SpriteRegion[] = [];
  for (const b of boundsMap.values()) {
    if (b.count < minSize) continue;
    regions.push({
      x: b.x1,
      y: b.y1,
      width: b.x2 - b.x1 + 1,
      height: b.y2 - b.y1 + 1,
      pixelCount: b.count,
    });
  }

  // ── 4. Merge nearby bounding boxes ───────────────────────────────────
  if (mergeGap > 0 && regions.length > 1) {
    regions = mergeOverlapping(regions, mergeGap);
  }

  // ── 5. Add padding, clamp to image bounds ────────────────────────────
  regions = regions.map((r) => ({
    x: Math.max(0, r.x - padding),
    y: Math.max(0, r.y - padding),
    width: Math.min(width - Math.max(0, r.x - padding), r.width + padding * 2),
    height: Math.min(height - Math.max(0, r.y - padding), r.height + padding * 2),
    pixelCount: r.pixelCount,
  }));

  // ── 6. Sort left→right, top→bottom ───────────────────────────────────
  regions.sort((a, b) => {
    const rowDiff = a.y - b.y;
    // Treat sprites within the same "row band" as the same row
    const rowTolerance = Math.min(a.height, b.height) * 0.5;
    if (Math.abs(rowDiff) < rowTolerance) return a.x - b.x;
    return rowDiff;
  });

  return regions;
}

/** Expand bounding boxes by gap, merge all that overlap, repeat until stable. */
function mergeOverlapping(regions: SpriteRegion[], gap: number): SpriteRegion[] {
  let changed = true;
  let rects = regions.slice();

  while (changed) {
    changed = false;
    const next: SpriteRegion[] = [];
    const used = new Uint8Array(rects.length);

    for (let i = 0; i < rects.length; i++) {
      if (used[i]) continue;
      let r = rects[i]!;

      for (let j = i + 1; j < rects.length; j++) {
        if (used[j]) continue;
        const s = rects[j]!;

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
export function isUniformGrid(regions: SpriteRegion[]): boolean {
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
