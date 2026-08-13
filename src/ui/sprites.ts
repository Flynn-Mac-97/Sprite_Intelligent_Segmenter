/**
 * Pixel helpers shared by the cards, the workspace canvas and the viewer.
 *
 * `SpriteAlternative.bitmap` is an `ImageBitmapSource`: an `ImageBitmap` on the
 * worker side, an `HTMLCanvasElement` once it reaches the UI (contracts.ts:48).
 * Everything here works on the UI side of that boundary.
 */
import type { AnalyzeResult, SpriteAlternative, SpriteData } from '../core/contracts';
import { createSprite } from '../state/commands';

/** Narrow an `ImageBitmapSource` to something `drawImage` accepts. */
export function toDrawable(source: ImageBitmapSource): CanvasImageSource | null {
  if (source instanceof Blob) return null;
  if (typeof ImageData !== 'undefined' && source instanceof ImageData) return null;
  return source as CanvasImageSource;
}

export function bitmapToCanvas(bitmap: ImageBitmap): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, 0, 0);
  }
  return canvas;
}

export function activeAlternative(sprite: SpriteData): SpriteAlternative | null {
  return (
    sprite.alternatives.find((alt) => alt.id === sprite.activeAlternativeId) ??
    sprite.alternatives[0] ??
    null
  );
}

export function activeAlternativeIndex(sprite: SpriteData): number {
  const index = sprite.alternatives.findIndex((alt) => alt.id === sprite.activeAlternativeId);
  return index < 0 ? 0 : index;
}

/**
 * Largest whole-number scale that fits `w × h` inside the box. Never returns 0:
 * a sprite larger than the box is drawn at 1× and the container scrolls, so a
 * pixel is always a pixel (never a blurred half one).
 */
export function integerScale(w: number, h: number, boxW: number, boxH: number): number {
  if (w <= 0 || h <= 0) return 1;
  return Math.max(1, Math.floor(Math.min(boxW / w, boxH / h)));
}

/**
 * Snap a raw fit ratio to something a nearest-neighbour draw can honour: a
 * whole number of screen pixels per source pixel, or a whole number of source
 * pixels per screen pixel. A fractional scale such as 104/105 drops one pixel
 * column and tears the sprite.
 */
function snapToWholeRatio(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  if (raw >= 1) return Math.floor(raw);
  return 1 / Math.ceil(1 / raw);
}

/**
 * The longest side any sprite on the sheet will draw — the measurement the
 * grid's single thumbnail scale is derived from.
 */
export function longestSpriteSide(sprites: readonly SpriteData[]): number {
  let longest = 0;
  for (const sprite of sprites) {
    const alternative = activeAlternative(sprite);
    if (!alternative) continue;
    longest = Math.max(longest, alternative.width, alternative.height);
  }
  return longest;
}

/**
 * ONE thumbnail scale for the whole sheet.
 *
 * Scaling each card to its own box inverts the only thing a sprite grid has to
 * communicate. Measured on a real sheet with a 104 px box: a 49×49 sprite took
 * `floor(104/49) = 2` and drew ~74 px across, while a 65×65 sprite took
 * `floor(104/65) = 1` and drew ~60 px — the smaller sprite rendered *larger*
 * than the bigger one. Relative size has to survive the grid, so every card
 * paints at the same ratio, derived from the largest sprite on the sheet and
 * snapped so a source pixel is still a whole number of screen pixels.
 *
 * Because the ratio comes from the longest side on the sheet, nothing can
 * overflow its box at that ratio; `SpriteCard` still clamps per card, which
 * only bites in the frame after a generated alternative arrives larger than
 * anything measured here.
 */
export function sheetThumbnailScale(longestSide: number, box: number): number {
  if (longestSide <= 0 || box <= 0) return 1;
  return snapToWholeRatio(box / longestSide);
}

/**
 * Per-card clamp: never draw a sprite larger than the box it sits in. Same
 * snapping rule as the sheet scale, so a clamped card is still pixel-exact.
 */
export function thumbnailScale(w: number, h: number, boxW: number, boxH: number): number {
  if (w <= 0 || h <= 0) return 1;
  return snapToWholeRatio(Math.min(boxW / w, boxH / h));
}

/**
 * Paint one alternative into a canvas at `scale`, nearest-neighbour.
 * Returns the drawn size so the caller can lay out around it.
 */
export function paintAlternative(
  canvas: HTMLCanvasElement,
  alternative: SpriteAlternative,
  scale: number,
): { width: number; height: number } {
  const width = Math.max(1, Math.round(alternative.width * scale));
  const height = Math.max(1, Math.round(alternative.height * scale));
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const drawable = toDrawable(alternative.bitmap);
  if (!ctx || !drawable) return { width, height };
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(drawable, 0, 0, width, height);
  return { width, height };
}

/**
 * Turn a finished analyze run into sprites.
 *
 * The crops the worker transfers back are kept as `ImageBitmap`s rather than
 * copied into canvases. Copying 48 — or 400 — crops is a single synchronous
 * burst on the main thread the moment the worker replies, which is exactly the
 * >50 ms task TARGET.md outcome 2 forbids. `ImageBitmap` is a `CanvasImageSource`
 * and an `ImageBitmapSource`, so cards, the viewer, the manifest reader and the
 * ZIP writer all take it unchanged, and only the cards actually on screen ever
 * rasterise anything. It is immutable too, so undo still restores identical
 * pixels.
 */
export function spritesFromResult(result: AnalyzeResult, baseName: string): SpriteData[] {
  const pad = String(result.regions.length).length;
  return result.regions.map((region, index) => {
    const crop = result.crops[index];
    return createSprite({
      id: region.id,
      name: `${baseName}_${String(index + 1).padStart(pad, '0')}`,
      region,
      crop: crop
        ? { bitmap: crop, width: crop.width, height: crop.height }
        : { bitmap: document.createElement('canvas'), width: 0, height: 0 },
    });
  });
}

/** `hero sheet.png` → `hero_sheet`, so generated names are file-safe. */
export function baseNameFromFile(fileName: string): string {
  const withoutExtension = fileName.replace(/\.[^.]+$/, '');
  return withoutExtension.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'sprite';
}
