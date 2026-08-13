/**
 * The 4096×4096 reference sheet TARGET.md's performance baseline names
 * ("largest sheet = 4096×4096 RGBA").
 *
 * It is generated rather than committed: the PNG would be tens of megabytes and
 * the corpus in `tools/make-fixtures.mjs` deliberately stops at 1024² so the
 * repository stays small. The shape mirrors the `grid-uniform` and `dense-48`
 * fixtures from that corpus, scaled up — a solid dark background with a regular
 * grid of opaque frames — because that is the sheet a pixel pipeline is slowest
 * on: the flood fill has to walk the whole background, connected-component
 * labelling has to walk every opaque pixel, and the erosion and feather passes
 * have a long alpha boundary to trace.
 *
 * Deterministic (seeded PRNG, no `Math.random`), so a timing regression is a
 * timing regression and not a different sheet.
 */
import type { PixelBuffer } from '../../src/core/imageOps';

export const REFERENCE_SIDE = 4096;

/** 16 × 16 frames, which is a realistic dense sheet at this size. */
const FRAMES_PER_SIDE = 16;
const CELL = REFERENCE_SIDE / FRAMES_PER_SIDE; // 256
const SPRITE = 200;

/** Frames are 56 px apart, well outside any sane merge gap, so none coalesce. */
export const REFERENCE_REGIONS = FRAMES_PER_SIDE * FRAMES_PER_SIDE;

const BACKGROUND = { r: 24, g: 26, b: 32 } as const;

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

export function referenceSheet(): PixelBuffer {
  const side = REFERENCE_SIDE;
  const data = new Uint8ClampedArray(side * side * 4);

  for (let index = 0; index < side * side; index++) {
    data[index * 4] = BACKGROUND.r;
    data[index * 4 + 1] = BACKGROUND.g;
    data[index * 4 + 2] = BACKGROUND.b;
    data[index * 4 + 3] = 255;
  }

  const random = prng(20260813);
  const radius = SPRITE / 2;
  const inset = Math.floor((CELL - SPRITE) / 2);

  for (let row = 0; row < FRAMES_PER_SIDE; row++) {
    for (let column = 0; column < FRAMES_PER_SIDE; column++) {
      const originX = column * CELL + inset;
      const originY = row * CELL + inset;
      const r = 60 + Math.floor(random() * 180);
      const g = 60 + Math.floor(random() * 180);
      const b = 60 + Math.floor(random() * 180);

      for (let y = 0; y < SPRITE; y++) {
        for (let x = 0; x < SPRITE; x++) {
          const dx = x - radius;
          const dy = y - radius;
          if (dx * dx + dy * dy > radius * radius) continue;
          const index = ((originY + y) * side + originX + x) * 4;
          data[index] = r;
          data[index + 1] = g;
          data[index + 2] = b;
          data[index + 3] = 255;
        }
      }

      // A darker detail block, like the corpus frames, so the interior is not
      // one flat colour the compiler or the cache can shortcut.
      for (let y = 60; y < 100; y++) {
        for (let x = 60; x < 140; x++) {
          const index = ((originY + y) * side + originX + x) * 4;
          data[index] = 16;
          data[index + 1] = 16;
          data[index + 2] = 20;
          data[index + 3] = 255;
        }
      }
    }
  }

  return { data, width: side, height: side };
}
