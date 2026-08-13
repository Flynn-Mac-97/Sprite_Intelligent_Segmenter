/**
 * Pipeline tests — node environment, no DOM.
 *
 * The processors take structural `{data, width, height}` buffers precisely so
 * they can be driven headless; `ImageData` never exists here. These mirror the
 * assertions in `server/bg-remover-test.mjs` and `server/scaler-test.mjs` and
 * extend them to slicing, cropping and chunk-level cancellation.
 */

import { describe, expect, it } from 'vitest';

import {
  type PixelBuffer,
  CancelledError,
  cropPixels,
  isCancelled,
  runInBands,
  squareCropPixels,
} from '../src/core/imageOps';
import { removeBackground, sampleBackgroundColor } from '../src/core/processors/bgRemover';
import { isUniformGrid, sliceSprites } from '../src/core/processors/slicer';
import {
  detectPixelArtScale,
  resolveExportScale,
  scaleNearest,
} from '../src/core/processors/scaler';
import { sha256Hex } from '../src/core/hash';

// ── Fixtures ──────────────────────────────────────────────────────────────

type Rgba = [number, number, number, number?];

/** Stand-in for `new ImageData(...)`, which node does not have. */
function makeImage(width: number, height: number, color: Rgba): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = color[0];
    data[i * 4 + 1] = color[1];
    data[i * 4 + 2] = color[2];
    data[i * 4 + 3] = color[3] ?? 255;
  }
  return { data, width, height };
}

function setPixel(image: PixelBuffer, x: number, y: number, color: Rgba): void {
  const i = (y * image.width + x) * 4;
  image.data[i] = color[0];
  image.data[i + 1] = color[1];
  image.data[i + 2] = color[2];
  image.data[i + 3] = color[3] ?? 255;
}

function fillRect(
  image: PixelBuffer,
  x: number,
  y: number,
  width: number,
  height: number,
  color: Rgba,
): void {
  for (let dy = 0; dy < height; dy++) {
    for (let dx = 0; dx < width; dx++) setPixel(image, x + dx, y + dy, color);
  }
}

function alphaAt(image: PixelBuffer, x: number, y: number): number {
  return image.data[(y * image.width + x) * 4 + 3] ?? -1;
}

function rgbAt(image: PixelBuffer, x: number, y: number): [number, number, number] {
  const i = (y * image.width + x) * 4;
  return [image.data[i] ?? -1, image.data[i + 1] ?? -1, image.data[i + 2] ?? -1];
}

/** Green sheet, red square, green hole in the middle of the square. */
function makeRing(): PixelBuffer {
  const image = makeImage(13, 13, [0, 255, 0, 255]);
  for (let y = 3; y <= 9; y++) {
    for (let x = 3; x <= 9; x++) setPixel(image, x, y, [220, 30, 40, 255]);
  }
  for (let y = 5; y <= 7; y++) {
    for (let x = 5; x <= 7; x++) setPixel(image, x, y, [0, 255, 0, 255]);
  }
  return image;
}

const NO_TRIM = { edgeTrim: 0, innerStroke: 0 } as const;

// ── Background removal ────────────────────────────────────────────────────

describe('sampleBackgroundColor', () => {
  it('takes the median of the four corner patches', async () => {
    const image = makeImage(40, 40, [10, 20, 30, 255]);
    fillRect(image, 8, 8, 24, 24, [200, 100, 50, 255]);
    expect(sampleBackgroundColor(image)).toEqual({ r: 10, g: 20, b: 30 });
  });

  it('samples real pixels on images smaller than the corner patch', () => {
    // The legacy version indexed outside the buffer here and reported white.
    const image = makeImage(1, 1, [12, 34, 56, 255]);
    expect(sampleBackgroundColor(image)).toEqual({ r: 12, g: 34, b: 56 });
  });

  it('returns a colour that is actually on the sheet when sprites hold two corners', () => {
    // Per-channel medians of a multi-modal sample are not a colour: with two
    // opposite corners covered, each channel's median came from a different
    // corner and the result existed nowhere on the sheet.
    const background: Rgba = [26, 28, 34, 255];
    const image = makeImage(160, 120, background);
    fillRect(image, 0, 0, 40, 40, [214, 92, 60, 255]); // top-left
    fillRect(image, 120, 80, 40, 40, [60, 168, 214, 255]); // bottom-right

    const sampled = sampleBackgroundColor(image);
    expect(sampled).toEqual({ r: 26, g: 28, b: 34 });

    // The invariant, stated directly: the sampled colour must sit on a real
    // pixel of the sheet, not between two of them.
    let found = false;
    for (let i = 0; i < image.data.length && !found; i += 4) {
      found =
        image.data[i] === sampled.r &&
        image.data[i + 1] === sampled.g &&
        image.data[i + 2] === sampled.b;
    }
    expect(found).toBe(true);
  });

  it('removes the background of a sheet whose sprites hold two corners', async () => {
    const image = makeImage(160, 120, [26, 28, 34, 255]);
    fillRect(image, 0, 0, 40, 40, [214, 92, 60, 255]);
    fillRect(image, 120, 80, 40, 40, [60, 168, 214, 255]);
    fillRect(image, 66, 46, 28, 28, [120, 200, 90, 255]);

    const cleaned = await removeBackground(image, { tolerance: 30, ...NO_TRIM });
    const regions = await sliceSprites(cleaned, { minSpriteSize: 64, mergeGap: 4, padding: 2 });

    // Background gone, sprites kept, and three sprites rather than one
    // whole-sheet region that no in-app edit could recover.
    expect(alphaAt(cleaned, 80, 20)).toBe(0);
    expect(alphaAt(cleaned, 20, 20)).toBe(255);
    expect(regions).toHaveLength(3);
  });
});

describe('removeBackground', () => {
  it('clears a solid background and keeps the sprite', async () => {
    const image = makeImage(24, 24, [0, 255, 0, 255]);
    fillRect(image, 8, 8, 8, 8, [220, 30, 40, 255]);

    const result = await removeBackground(image, { tolerance: 30, ...NO_TRIM });

    expect(alphaAt(result, 0, 0)).toBe(0);
    expect(alphaAt(result, 23, 23)).toBe(0);
    expect(alphaAt(result, 12, 12)).toBe(255);
  });

  it('relaxes tolerance for near-white JPEG-ish backgrounds', async () => {
    const image = makeImage(32, 32, [250, 250, 250, 255]);
    // Compression-style noise the caller's tolerance of 5 could never absorb.
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const jitter = ((x * 7 + y * 13) % 7) - 3;
        setPixel(image, x, y, [250 + jitter, 249 + jitter, 251 + jitter, 255]);
      }
    }
    fillRect(image, 12, 12, 8, 8, [200, 40, 40, 255]);

    const result = await removeBackground(image, { tolerance: 5, ...NO_TRIM });

    expect(alphaAt(result, 0, 0)).toBe(0);
    expect(alphaAt(result, 31, 5)).toBe(0);
    expect(alphaAt(result, 15, 15)).toBe(255);
  });

  it('leaves pre-cut images untouched', async () => {
    const image = makeRing();
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 13; x++) setPixel(image, x, y, [0, 0, 0, 0]);
    }

    const result = await removeBackground(image, { tolerance: 8, ...NO_TRIM });

    expect(alphaAt(result, 6, 6)).toBe(255);
    expect(result.data).not.toBe(image.data);
  });

  it('removes enclosed background', async () => {
    const result = await removeBackground(makeRing(), { tolerance: 8, ...NO_TRIM });
    expect(alphaAt(result, 6, 6)).toBe(0);
    expect(alphaAt(result, 4, 4)).toBeGreaterThan(0);
  });

  it('preserves enclosed background in safe mode', async () => {
    const result = await removeBackground(makeRing(), {
      tolerance: 8,
      ...NO_TRIM,
      removeEnclosedBackground: false,
    });
    expect(alphaAt(result, 6, 6)).toBe(255);
  });

  it('absorbs compression drift in the enclosed region', async () => {
    const image = makeRing();
    setPixel(image, 6, 6, [3, 249, 2, 255]);
    const result = await removeBackground(image, { tolerance: 10, ...NO_TRIM });
    expect(alphaAt(result, 6, 6)).toBe(0);
  });

  it('trades sprite detail for chroma-key completeness via the toggle', async () => {
    const image = makeRing();
    setPixel(image, 4, 4, [0, 255, 0, 255]);

    const keyed = await removeBackground(image, { tolerance: 8, ...NO_TRIM });
    const safe = await removeBackground(image, {
      tolerance: 8,
      ...NO_TRIM,
      removeEnclosedBackground: false,
    });

    expect(alphaAt(keyed, 4, 4)).toBe(0);
    expect(alphaAt(safe, 4, 4)).toBeGreaterThan(0);
  });

  it('erodes background fringe over multiple passes', async () => {
    const image = makeImage(24, 24, [0, 255, 0, 255]);
    fillRect(image, 8, 8, 8, 8, [220, 30, 40, 255]);
    // One-pixel halo of blended background: outside the flood-fill tolerance
    // (1025 > 900) but inside the first erosion pass (1025 < 1406).
    fillRect(image, 7, 7, 10, 1, [20, 240, 20, 255]);
    fillRect(image, 7, 16, 10, 1, [20, 240, 20, 255]);

    const trimmed = await removeBackground(image, { tolerance: 30, edgeTrim: 2, innerStroke: 0 });
    const untrimmed = await removeBackground(image, { tolerance: 30, ...NO_TRIM });

    expect(alphaAt(trimmed, 8, 7)).toBe(0);
    expect(alphaAt(untrimmed, 8, 7)).toBeGreaterThan(0);
  });

  it('tints the edge ring toward black for the inner stroke', async () => {
    const image = makeImage(24, 24, [0, 255, 0, 255]);
    fillRect(image, 8, 8, 8, 8, [200, 200, 200, 255]);

    const result = await removeBackground(image, {
      tolerance: 30,
      edgeTrim: 0,
      innerStroke: 50,
    });

    expect(rgbAt(result, 8, 8)).toEqual([100, 100, 100]);
    // The interior never borders transparency, so it keeps its colour.
    expect(rgbAt(result, 12, 12)).toEqual([200, 200, 200]);
  });

  it('reports a monotonic 0–1 ratio that ends at 1', async () => {
    const image = makeImage(32, 32, [0, 255, 0, 255]);
    fillRect(image, 8, 8, 16, 16, [220, 30, 40, 255]);

    const ratios: number[] = [];
    await removeBackground(
      image,
      { tolerance: 30, edgeTrim: 1, innerStroke: 10 },
      { bandPixels: 64, onProgress: (ratio) => ratios.push(ratio) },
    );

    expect(ratios.length).toBeGreaterThan(4);
    expect(ratios[ratios.length - 1]).toBe(1);
    for (let i = 1; i < ratios.length; i++) {
      expect(ratios[i]).toBeGreaterThanOrEqual(ratios[i - 1] ?? 0);
    }
  });
});

// ── Slicing ───────────────────────────────────────────────────────────────

describe('sliceSprites', () => {
  /** Transparent sheet with opaque blocks — i.e. a post-removal buffer. */
  function sheet(width: number, height: number): PixelBuffer {
    return makeImage(width, height, [0, 0, 0, 0]);
  }

  it('splits disconnected components', async () => {
    const image = sheet(32, 16);
    fillRect(image, 2, 2, 6, 6, [255, 0, 0, 255]);
    fillRect(image, 20, 2, 6, 6, [0, 0, 255, 255]);

    const regions = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });

    expect(regions).toHaveLength(2);
    expect(regions[0]).toMatchObject({ x: 2, y: 2, width: 6, height: 6, pixelCount: 36 });
    expect(regions[1]).toMatchObject({ x: 20, y: 2, width: 6, height: 6 });
    expect(regions[0]?.origin).toBe('detected');
    expect(regions[0]?.id).not.toBe(regions[1]?.id);
  });

  it('drops components below the minimum size', async () => {
    const image = sheet(32, 16);
    fillRect(image, 2, 2, 6, 6, [255, 0, 0, 255]);
    setPixel(image, 25, 9, [0, 0, 255, 255]);

    const regions = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });

    expect(regions).toHaveLength(1);
    expect(regions[0]?.x).toBe(2);
  });

  it('merges boxes inside the gap and keeps wider ones apart', async () => {
    const image = sheet(32, 16);
    fillRect(image, 2, 2, 6, 6, [255, 0, 0, 255]);
    fillRect(image, 11, 2, 6, 6, [0, 0, 255, 255]); // three empty columns between

    const merged = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 4, padding: 0 });
    const apart = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ x: 2, y: 2, width: 15, height: 6, pixelCount: 72 });
    expect(apart).toHaveLength(2);
  });

  it('pads and clamps to the image bounds', async () => {
    const image = sheet(32, 32);
    fillRect(image, 0, 0, 6, 6, [255, 0, 0, 255]);
    fillRect(image, 26, 26, 6, 6, [0, 0, 255, 255]);

    const regions = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 2 });

    expect(regions[0]).toMatchObject({ x: 0, y: 0, width: 10, height: 10 });
    expect(regions[1]).toMatchObject({ x: 24, y: 24, width: 8, height: 8 });
    for (const region of regions) {
      expect(region.x + region.width).toBeLessThanOrEqual(32);
      expect(region.y + region.height).toBeLessThanOrEqual(32);
    }
  });

  it('sorts by row band, then left to right', async () => {
    const image = sheet(32, 32);
    fillRect(image, 20, 2, 6, 6, [255, 0, 0, 255]);
    fillRect(image, 2, 3, 6, 6, [0, 255, 0, 255]);
    fillRect(image, 2, 20, 6, 6, [0, 0, 255, 255]);

    const regions = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });

    expect(regions.map((r) => [r.x, r.y])).toEqual([
      [2, 3],
      [20, 2],
      [2, 20],
    ]);
  });

  it('ignores near-transparent pixels below the alpha threshold', async () => {
    const image = sheet(32, 16);
    fillRect(image, 2, 2, 6, 6, [255, 0, 0, 8]);

    const regions = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });

    expect(regions).toHaveLength(0);
  });
});

// ── Merge: equivalence with the legacy sweep, and cost at scale ──────────

/**
 * Brute-force oracle for the merge rule: group boxes by the transitive closure
 * of *pairwise* adjacency, measured on original geometry, then union each group.
 *
 * This deliberately replaces the pre-migration sweep, which tested each
 * candidate against the accumulating union rectangle and so chained proximity
 * through empty space. Grouping and geometry are computed here in the most
 * obvious O(n²) way, so the grid index in `sliceSprites` is checked against a
 * definition rather than against a second copy of itself.
 */
function pairwiseMerge(boxes: Box[], gap: number): Box[] {
  const parent = boxes.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root] ?? root;
    return root;
  };

  for (let a = 0; a < boxes.length; a++) {
    for (let b = a + 1; b < boxes.length; b++) {
      const one = boxes[a];
      const two = boxes[b];
      if (!one || !two) continue;
      const apart =
        one.x - gap > two.x + two.width ||
        two.x - gap > one.x + one.width ||
        one.y - gap > two.y + two.height ||
        two.y - gap > one.y + one.height;
      if (apart) continue;
      const rootA = find(a);
      const rootB = find(b);
      if (rootA !== rootB) parent[rootB] = rootA;
    }
  }

  const byGroup = new Map<number, Box>();
  for (let index = 0; index < boxes.length; index++) {
    const box = boxes[index];
    if (!box) continue;
    const root = find(index);
    const target = byGroup.get(root);
    if (!target) {
      byGroup.set(root, { ...box });
      continue;
    }
    const x1 = Math.min(target.x, box.x);
    const y1 = Math.min(target.y, box.y);
    const x2 = Math.max(target.x + target.width, box.x + box.width);
    const y2 = Math.max(target.y + target.height, box.y + box.height);
    target.x = x1;
    target.y = y1;
    target.width = x2 - x1;
    target.height = y2 - y1;
    target.pixelCount += box.pixelCount;
  }
  return [...byGroup.values()];
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  pixelCount: number;
}

function asBoxes(regions: readonly { x: number; y: number; width: number; height: number; pixelCount: number }[]): Box[] {
  return regions.map((r) => ({
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    pixelCount: r.pixelCount,
  }));
}

function canonical(boxes: readonly Box[]): string {
  return boxes
    .map((b) => `${b.x},${b.y},${b.width},${b.height},${b.pixelCount}`)
    .sort()
    .join(' | ');
}

/** Deterministic PRNG so a failure is reproducible. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe('merge', () => {
  it('merges a chain transitively, even where the ends never touch', async () => {
    const image = makeImage(64, 16, [0, 0, 0, 0]);
    // Three blobs 3 px apart: A reaches B, B reaches C, A never reaches C.
    fillRect(image, 2, 4, 4, 4, [255, 0, 0, 255]);
    fillRect(image, 9, 4, 4, 4, [0, 255, 0, 255]);
    fillRect(image, 16, 4, 4, 4, [0, 0, 255, 255]);

    const regions = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 3, padding: 0 });

    expect(regions).toHaveLength(1);
    expect(regions[0]).toMatchObject({ x: 2, y: 4, width: 18, height: 4, pixelCount: 48 });
  });

  it('does not let a union reach a box that neither part could', async () => {
    // A horizontal bar and a vertical bar, within the gap of each other, form
    // an L. Their union is a square whose empty corner holds C — so C is well
    // inside the union's bounding box while being 12 px from either bar. The
    // published rule is proximity between regions, so C stays its own sprite.
    // This is the shape `large-1024.png` produces, in miniature.
    const image = makeImage(32, 32, [0, 0, 0, 0]);
    fillRect(image, 0, 0, 20, 4, [255, 0, 0, 255]); // A: x 0–19, y 0–3
    fillRect(image, 0, 6, 4, 14, [0, 255, 0, 255]); // B: x 0–3,  y 6–19
    fillRect(image, 16, 16, 4, 4, [0, 0, 255, 255]); // C: x 16–19, y 16–19

    const gap = 2;
    const unmerged = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });
    const merged = await sliceSprites(image, { minSpriteSize: 4, mergeGap: gap, padding: 0 });

    expect(unmerged).toHaveLength(3);
    expect(merged).toHaveLength(2);
    expect(canonical(asBoxes(merged))).toBe(canonical(pairwiseMerge(asBoxes(unmerged), gap)));
    // A+B fused into the L's bounding box; C untouched inside its empty corner.
    expect(canonical(asBoxes(merged))).toContain('16,16,4,4,16');
  });

  it('chains A–B–C only where B genuinely bridges them', async () => {
    // A–B and B–C are each within the gap; A–C are far apart. With B present
    // all three are one sprite; remove B and A and C must not fuse.
    const gap = 4;
    const withBridge = makeImage(64, 16, [0, 0, 0, 0]);
    fillRect(withBridge, 2, 4, 4, 4, [255, 0, 0, 255]); // A: x 2–5
    fillRect(withBridge, 9, 4, 4, 4, [0, 255, 0, 255]); // B: x 9–12
    fillRect(withBridge, 16, 4, 4, 4, [0, 0, 255, 255]); // C: x 16–19

    const bridged = await sliceSprites(withBridge, { minSpriteSize: 4, mergeGap: gap, padding: 0 });
    expect(bridged).toHaveLength(1);
    expect(bridged[0]).toMatchObject({ x: 2, y: 4, width: 18, height: 4 });

    // Same A and C, no B: 10 px of empty space, far outside a 4 px gap.
    const withoutBridge = makeImage(64, 16, [0, 0, 0, 0]);
    fillRect(withoutBridge, 2, 4, 4, 4, [255, 0, 0, 255]);
    fillRect(withoutBridge, 16, 4, 4, 4, [0, 0, 255, 255]);

    const unbridged = await sliceSprites(withoutBridge, {
      minSpriteSize: 4,
      mergeGap: gap,
      padding: 0,
    });
    expect(unbridged).toHaveLength(2);
  });

  it('matches the legacy sweep across randomised layouts', async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const random = prng(seed * 7919);
      const image = makeImage(96, 96, [0, 0, 0, 0]);
      for (let blob = 0; blob < 40; blob++) {
        const x = Math.floor(random() * 88);
        const y = Math.floor(random() * 88);
        const size = 2 + Math.floor(random() * 6);
        fillRect(image, x, y, Math.min(size, 96 - x), Math.min(size, 96 - y), [255, 0, 0, 255]);
      }

      const gap = 1 + (seed % 5);
      const unmerged = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });
      const merged = await sliceSprites(image, { minSpriteSize: 4, mergeGap: gap, padding: 0 });

      expect(canonical(asBoxes(merged)), `seed ${seed}, gap ${gap}`).toBe(
        canonical(pairwiseMerge(asBoxes(unmerged), gap)),
      );
    }
  });

  it('handles a box that spans more grid cells than it is worth indexing', async () => {
    // A staircase across the sheet is one connected component whose bounding box
    // covers everything, among thousands of tiny ones. The tiny boxes drive the
    // cell size down, so the staircase spans ~16 000 cells and takes the
    // oversized path — compared linearly instead of being indexed cell by cell.
    const side = 512;
    const image = makeImage(side, side, [0, 0, 0, 0]);
    for (let y = 0; y + 2 <= side; y += 8) {
      for (let x = 0; x + 2 <= side; x += 8) fillRect(image, x, y, 2, 2, [255, 40, 40, 255]);
    }
    // 4-connected, so the diagonal needs the extra pixel to stay one component.
    for (let i = 0; i + 1 < side; i++) {
      setPixel(image, i, i, [40, 255, 40, 255]);
      setPixel(image, i + 1, i, [40, 255, 40, 255]);
    }

    const gap = 1;
    const unmerged = await sliceSprites(image, { minSpriteSize: 4, mergeGap: 0, padding: 0 });
    const merged = await sliceSprites(image, { minSpriteSize: 4, mergeGap: gap, padding: 0 });

    // The staircase really is the full-sheet box that forces the oversized path.
    expect(unmerged.some((r) => r.width >= side - 1 && r.height >= side - 1)).toBe(true);
    expect(unmerged.length).toBeGreaterThan(1000);
    expect(canonical(asBoxes(merged))).toBe(canonical(pairwiseMerge(asBoxes(unmerged), gap)));
  });
});

/**
 * A sheet that produces tens of thousands of components.
 *
 * The 4096² reference sheet spaces its frames far enough apart that nothing
 * coalesces, so it never exercised the merge sweep — which ran anyway, over
 * every pair, and was the slowest thing in the pipeline at scale. This is the
 * shape that catches it: many small components, none of which merge.
 */
function noisySheet(side: number, pitch: number): PixelBuffer {
  const image = makeImage(side, side, [0, 0, 0, 0]);
  for (let y = 0; y + 2 <= side; y += pitch) {
    for (let x = 0; x + 2 <= side; x += pitch) {
      fillRect(image, x, y, 2, 2, [255, 40, 40, 255]);
    }
  }
  return image;
}

describe('high component counts', () => {
  const SIDE = 2048;
  const PITCH = 8;
  const EXPECTED = (SIDE / PITCH) * (SIDE / PITCH); // 65 536 components

  it('stays banded when the sheet yields tens of thousands of components', async () => {
    const image = noisySheet(SIDE, PITCH);

    const ticks: number[] = [];
    const started = Date.now();
    const regions = await sliceSprites(
      image,
      { minSpriteSize: 4, mergeGap: 4, padding: 0 },
      { onProgress: () => ticks.push(Date.now()) },
    );
    const finished = Date.now();

    expect(regions).toHaveLength(EXPECTED);

    // The blobs are 6 px apart, so none merge — but the sweep still has to look
    // at all 65 536 of them. Comparing every pair is ~2 G comparisons in one
    // unbroken block (measured at 4.4 s); the widest gap between progress ticks
    // is what catches it. TARGET.md's limit is 500 ms, and the measured gap
    // with banding is around 20 ms, so this discriminates rather than just
    // restating the contract.
    let widest = 0;
    let previous = started;
    for (const tick of ticks) {
      if (tick - previous > widest) widest = tick - previous;
      previous = tick;
    }
    widest = Math.max(widest, finished - previous);

    expect(widest).toBeLessThan(500);
    // Measured at ~300 ms here; comparing every pair spends 4.4 s in the merge
    // alone. The bound is loose enough for a slow machine and still well clear
    // of quadratic behaviour.
    expect(finished - started).toBeLessThan(3000);
  });

  it('cancels mid-merge rather than finishing the sweep', async () => {
    const image = noisySheet(SIDE, PITCH);
    const signal = { cancelled: false };
    let error: unknown;

    try {
      await sliceSprites(
        image,
        { minSpriteSize: 4, mergeGap: 4, padding: 0 },
        {
          signal,
          // Flip only once the walk is done and the merge is under way.
          onProgress: (ratio) => {
            if (ratio > 0.92) signal.cancelled = true;
          },
        },
      );
    } catch (caught) {
      error = caught;
    }

    expect(isCancelled(error)).toBe(true);
  });
});

describe('isUniformGrid', () => {
  it('detects equal-sized frames', () => {
    expect(isUniformGrid([
      { width: 16, height: 16 },
      { width: 16, height: 16 },
      { width: 17, height: 16 },
    ])).toBe(true);
  });

  it('rejects ragged sets and single regions', () => {
    expect(isUniformGrid([{ width: 16, height: 16 }, { width: 40, height: 9 }])).toBe(false);
    expect(isUniformGrid([{ width: 16, height: 16 }])).toBe(false);
  });
});

// ── Cropping ──────────────────────────────────────────────────────────────

describe('cropPixels', () => {
  it('copies the rect and leaves out-of-bounds pixels transparent', () => {
    const image = makeImage(8, 8, [10, 20, 30, 255]);
    setPixel(image, 6, 6, [200, 100, 50, 255]);

    const crop = cropPixels(image, 5, 5, 4, 4);

    expect(crop.width).toBe(4);
    expect(rgbAt(crop, 1, 1)).toEqual([200, 100, 50]);
    expect(alphaAt(crop, 3, 3)).toBe(0); // outside the source
  });

  it('offsets the copy correctly when the rect starts before the origin', () => {
    // The row-wise copy has to shift the destination by the clipped amount;
    // a per-pixel loop got this for free, memcpy does not.
    const image = makeImage(8, 8, [10, 20, 30, 255]);
    setPixel(image, 0, 0, [200, 100, 50, 255]);

    const crop = cropPixels(image, -2, -3, 6, 6);

    expect(alphaAt(crop, 0, 0)).toBe(0); // left of, and above, the source
    expect(alphaAt(crop, 1, 2)).toBe(0);
    expect(rgbAt(crop, 2, 3)).toEqual([200, 100, 50]); // source (0,0)
    expect(rgbAt(crop, 3, 4)).toEqual([10, 20, 30]); // source (1,1)
  });
});

describe('squareCropPixels', () => {
  it('centres a square and composites the raw colours over the background', () => {
    const raw = makeImage(16, 16, [0, 255, 0, 255]);
    fillRect(raw, 4, 6, 8, 4, [200, 40, 40, 255]);
    const mask = makeImage(16, 16, [0, 255, 0, 0]);
    fillRect(mask, 4, 6, 8, 4, [200, 40, 40, 255]);

    const square = squareCropPixels(
      raw,
      mask,
      { x: 4, y: 6, width: 8, height: 4 },
      { r: 0, g: 255, b: 0 },
    );

    expect(square.width).toBe(8);
    expect(square.height).toBe(8);
    expect(rgbAt(square, 4, 4)).toEqual([200, 40, 40]); // sprite row
    expect(rgbAt(square, 4, 0)).toEqual([0, 255, 0]); // background padding
    expect(alphaAt(square, 0, 0)).toBe(255);
  });
});

// ── Scaling ───────────────────────────────────────────────────────────────

describe('scaler', () => {
  function makeBuffer(width: number, height: number, pixelAt: (x: number, y: number) => Rgba) {
    const image = makeImage(width, height, [0, 0, 0, 0]);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) setPixel(image, x, y, pixelAt(x, y));
    }
    return image;
  }

  it('detects 4x pixel blocks', () => {
    const image = makeBuffer(64, 64, (x, y) =>
      (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0
        ? [230, 40, 70, 255]
        : [30, 80, 210, 255],
    );

    expect(detectPixelArtScale(image)).toBe(0.25);
    expect(resolveExportScale(image, 'auto')).toBe(0.25);
    expect(resolveExportScale(image, 0.5)).toBe(0.5);
  });

  it('leaves native single-pixel art at 1x', () => {
    const image = makeBuffer(64, 64, (x, y) =>
      (x + y) % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255],
    );
    expect(detectPixelArtScale(image)).toBe(1);
  });

  it('duplicates pixels on nearest-neighbour upscale', () => {
    const image = makeBuffer(2, 2, (x, y) =>
      x === 0 && y === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255],
    );

    const scaled = scaleNearest(image, 2);

    expect([scaled.width, scaled.height]).toEqual([4, 4]);
    expect(rgbAt(scaled, 0, 0)).toEqual([255, 0, 0]);
    expect(rgbAt(scaled, 1, 1)).toEqual([255, 0, 0]);
    expect(rgbAt(scaled, 2, 0)).toEqual([0, 0, 255]);
  });

  it('picks the block colour on nearest-neighbour downscale', () => {
    const image = makeBuffer(4, 4, (x, y) =>
      Math.floor(x / 2) === 0 && Math.floor(y / 2) === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255],
    );

    const scaled = scaleNearest(image, 0.5);

    expect([scaled.width, scaled.height]).toEqual([2, 2]);
    expect(rgbAt(scaled, 0, 0)).toEqual([255, 0, 0]);
    expect(rgbAt(scaled, 1, 1)).toEqual([0, 0, 255]);
  });
});

// ── Cancellation ──────────────────────────────────────────────────────────

describe('chunk-level cancellation', () => {
  it('stops calling the band step once the signal flips', async () => {
    const signal = { cancelled: false };
    let bands = 0;

    const run = runInBands(1000, 10, { signal, sliceMs: 0, onProgress: () => {
      if (bands === 2) signal.cancelled = true;
    } }, () => {
      bands++;
    });

    await expect(run).rejects.toBeInstanceOf(CancelledError);
    expect(bands).toBe(2);
  });

  it('aborts removeBackground between bands', async () => {
    const image = makeImage(64, 64, [0, 255, 0, 255]);
    fillRect(image, 16, 16, 32, 32, [220, 30, 40, 255]);

    const signal = { cancelled: false };
    let updates = 0;
    let error: unknown;

    try {
      await removeBackground(
        image,
        { tolerance: 30, edgeTrim: 2, innerStroke: 20 },
        {
          signal,
          bandPixels: 64,
          sliceMs: 0,
          onProgress: () => {
            updates++;
            if (updates === 3) signal.cancelled = true;
          },
        },
      );
    } catch (caught) {
      error = caught;
    }

    expect(isCancelled(error)).toBe(true);
    expect((error as Error).name).toBe('AbortError');
    // A full run of this image reports hundreds of bands.
    expect(updates).toBeLessThan(10);
  });

  it('aborts sliceSprites between bands', async () => {
    const image = makeImage(64, 64, [0, 0, 0, 0]);
    fillRect(image, 4, 4, 40, 40, [255, 0, 0, 255]);

    const signal = { cancelled: false };
    let updates = 0;
    let error: unknown;

    try {
      await sliceSprites(
        image,
        { minSpriteSize: 4, mergeGap: 0, padding: 0 },
        {
          signal,
          bandPixels: 64,
          sliceMs: 0,
          onProgress: () => {
            updates++;
            if (updates === 3) signal.cancelled = true;
          },
        },
      );
    } catch (caught) {
      error = caught;
    }

    expect(isCancelled(error)).toBe(true);
    expect(updates).toBeLessThan(10);
  });
});

// ── Hashing ───────────────────────────────────────────────────────────────

describe('sha256Hex', () => {
  it('matches the published digest for "abc"', async () => {
    const bytes = new TextEncoder().encode('abc');
    expect(await sha256Hex(bytes)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('accepts a raw ArrayBuffer and hashes 64 hex chars', async () => {
    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    const digest = await sha256Hex(buffer);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(await sha256Hex(new Uint8Array([1, 2, 3, 4])));
  });
});
