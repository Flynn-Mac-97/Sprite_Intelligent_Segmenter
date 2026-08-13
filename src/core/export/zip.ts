/**
 * Archive export (TARGET.md outcome 1).
 *
 * Writes the deliverable a tools engineer receives:
 *
 *   atlas.png          every selected sprite packed into one texture
 *   sprites/<name>.png the same pixels again, one file per sprite
 *   manifest.json      where each sprite sits in the atlas, and how to place it
 *
 * The atlas is what makes the export loadable on its own: version 1 emitted
 * loose PNGs and a manifest whose rectangles indexed a source sheet that was
 * not in the archive, so no importer could consume it without the original
 * file. Now `frames[].frame` addresses `atlas.png`, which is right there.
 *
 * Trim is APPLIED here, not merely described: each sprite is cropped to its
 * opaque bounds before it is packed, and the margin that was cut is recorded as
 * `spriteSourceSize` inside `sourceSize` so an importer can put it back. The
 * geometry is recomputed from the pixels and checked against the manifest
 * before anything is written, so the bytes and the document cannot disagree.
 *
 * Browser-only module: it uses DOM canvases and `Blob`. The worker builds
 * manifests (see `../manifest/build.ts`), never archives.
 */

import JSZip from 'jszip';
import type { SpriteAlternative, SpriteData } from '../contracts';
import { cropPixels, type PixelBuffer } from '../imageOps';
import {
  DEFAULT_ALPHA_THRESHOLD,
  activeAlternative,
  baseFrameName,
  frameGeometry,
  measureTrim,
  scaledSize,
  serialiseManifest,
  type AtlasFrame,
  type AtlasManifest,
} from '../manifest/build';
import { assertValidManifest } from '../manifest/schema';
// The ported scaler is the pipeline workstream's; it keeps the legacy policy
// (`resolveExportScale` + nearest-neighbour) but works on `PixelBuffer` rather
// than on canvases, so this module reads pixels out and writes them back.
import { resolveExportScale, scaleNearest } from '../processors/scaler';

/** Name of the manifest entry inside every archive. */
export const MANIFEST_ENTRY = 'manifest.json';

/**
 * Fixed entry timestamp. ZIP records embed a modification time, so without this
 * two exports of the same sprites would differ byte for byte. 1980-01-01 is the
 * earliest date the ZIP format can represent.
 */
const ARCHIVE_DATE = new Date(Date.UTC(1980, 0, 1, 0, 0, 0));

export interface ExportArchiveInput {
  /**
   * The sprites to write, in the same order and of the same length as
   * `manifest.frames`. Filter for `selected` before calling.
   */
  sprites: SpriteData[];
  /** Manifest describing exactly these sprites, from `buildManifest`. */
  manifest: AtlasManifest;
  /**
   * The export scale policy the manifest was planned under. Pixels follow each
   * frame's own `scale`; this is checked against them so a caller cannot
   * export under one policy a manifest that was planned under another.
   */
  scale?: number | 'auto';
  /**
   * Alpha threshold used when the manifest was built. Must match, or the trim
   * recomputed here will disagree with the manifest and the export will refuse
   * to run rather than write mismatched pixels.
   */
  alphaThreshold?: number;
}

export interface ExportPlanEntry {
  /** Nearest-neighbour factor resolved for this sprite. */
  scale: number;
  /** UNTRIMMED pixel size at that scale — the manifest's `sourceSize`. */
  size: { width: number; height: number };
}

/**
 * Resolve the export-time scaling policy per sprite, exactly as the legacy
 * exporter did: `auto` infers a pixel-art block size from the pixels, a number
 * is taken literally. Feed the result to `buildManifest` so the manifest and
 * the archive are planned from one decision.
 */
export async function resolveExportPlan(
  sprites: SpriteData[],
  setting: number | 'auto',
): Promise<ExportPlanEntry[]> {
  const plan: ExportPlanEntry[] = [];
  for (const sprite of sprites) {
    const alternative = activeAlternative(sprite);
    const canvas = await alternativeCanvas(alternative);
    const scale =
      typeof setting === 'number'
        ? setting
        : canvas
          ? resolveExportScale(readPixels(canvas), setting)
          : 1;
    const width = alternative?.width ?? sprite.region.width;
    const height = alternative?.height ?? sprite.region.height;
    plan.push({ scale, size: scaledSize(width, height, scale) });
  }
  return plan;
}

/**
 * Build the export archive.
 *
 * Every sprite is written at the path its manifest frame declares, and blitted
 * into the atlas at the rectangle its frame declares, so an importer can
 * resolve either without guessing at a naming or packing rule.
 */
export async function exportArchive(input: ExportArchiveInput): Promise<Blob> {
  const { sprites, manifest } = input;
  const threshold = input.alphaThreshold ?? DEFAULT_ALPHA_THRESHOLD;

  // Validate before a single pixel is encoded. Putting this here rather than in
  // the caller means an invalid manifest cannot reach a user's disk by way of a
  // code path that forgot to check.
  assertValidManifest(manifest);
  assertScalePolicy(manifest, input.scale);

  const zip = new JSZip();
  const frames = matchFrames(sprites, manifest.frames);
  const atlas = createCanvas(manifest.atlas.width, manifest.atlas.height);
  const atlasContext = context2d(atlas);

  for (let index = 0; index < sprites.length; index++) {
    const sprite = sprites[index];
    const frame = frames[index];
    if (!sprite || !frame) {
      throw new Error(`No manifest frame for sprite at index ${index}; the archive would be missing a PNG.`);
    }
    if (frame.rotated) {
      throw new Error(`Frame "${frame.name}" is marked rotated; this exporter does not pack rotated frames.`);
    }

    const canvas = await alternativeCanvas(activeAlternative(sprite));
    if (!canvas) throw new Error(`Sprite "${sprite.name}" has no pixels to export.`);

    const output = renderFrame(canvas, frame, threshold, sprite.name);
    zip.file(frame.file, await canvasToPngBytes(output), { date: ARCHIVE_DATE });
    atlasContext.drawImage(output, frame.frame.x, frame.frame.y, frame.frame.width, frame.frame.height);
  }

  zip.file(manifest.atlas.file, await canvasToPngBytes(atlas), { date: ARCHIVE_DATE });
  zip.file(MANIFEST_ENTRY, serialiseManifest(manifest), { date: ARCHIVE_DATE });

  // Bytes in, bytes out. JSZip's Blob paths lean on `FileReader`, which the
  // browser has and node does not; going through an ArrayBuffer keeps the one
  // export routine runnable under test as well as in the page.
  const archive = await zip.generateAsync({
    type: 'arraybuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return new Blob([archive], { type: 'application/zip' });
}

/**
 * Crop, scale and verify one sprite.
 *
 * The trim is measured again here rather than taken on trust, and compared
 * field by field with the manifest. That is the only way the written pixels and
 * the geometry describing them can be guaranteed to agree: a manifest built
 * from different pixels, a different alpha threshold, or a stale sprite fails
 * loudly instead of producing an atlas whose rectangles are subtly wrong.
 */
function renderFrame(
  canvas: HTMLCanvasElement,
  frame: AtlasFrame,
  alphaThreshold: number,
  spriteName: string,
): HTMLCanvasElement {
  const buffer = readPixels(canvas);
  const measured = measureTrim(buffer, { width: buffer.width, height: buffer.height }, alphaThreshold);
  const geometry = frameGeometry(measured, frame.scale, frame.sourceSize);

  if (!sameRect(geometry.spriteSourceSize, frame.spriteSourceSize) || geometry.trimmed !== frame.trimmed) {
    throw new Error(
      `Sprite "${spriteName}" trims to ${rectText(geometry.spriteSourceSize)} (trimmed=${geometry.trimmed}) ` +
        `but its manifest frame declares ${rectText(frame.spriteSourceSize)} (trimmed=${frame.trimmed}). ` +
        'Build the manifest from the pixels you are exporting, with the same alphaThreshold.',
    );
  }

  const { trim } = measured;
  const untouched = !frame.trimmed && frame.scale === 1;
  const output = untouched
    ? canvas
    : writePixels(
        frame.scale === 1
          ? cropPixels(buffer, trim.x, trim.y, trim.width, trim.height)
          : scaleNearest(cropPixels(buffer, trim.x, trim.y, trim.width, trim.height), frame.scale),
      );

  if (output.width !== frame.frame.width || output.height !== frame.frame.height) {
    throw new Error(
      `Sprite "${spriteName}" exports at ${output.width}x${output.height} but its atlas rectangle is ` +
        `${frame.frame.width}x${frame.frame.height}.`,
    );
  }
  return output;
}

/**
 * A fixed export scale must match every frame's. `auto` is exempt: it is the
 * policy that lets frames differ.
 */
function assertScalePolicy(manifest: AtlasManifest, scale: number | 'auto' | undefined): void {
  if (typeof scale !== 'number') return;
  const mismatch = manifest.frames.find((frame) => frame.scale !== scale);
  if (mismatch) {
    throw new Error(
      `Frame "${mismatch.name}" was planned at scale ${mismatch.scale} but exportArchive was called with ` +
        `${scale}. Plan the manifest and the archive from one resolveExportPlan call.`,
    );
  }
}

/**
 * Pair sprites with their frames.
 *
 * Position is the ONLY pairing key: `buildManifest` emits one frame per input
 * sprite in order, so `frames[i]` describes `sprites[i]`. Names cannot be used,
 * even as a fallback — `SpriteData.name` is not unique (two animation frames
 * called `idle` are ordinary) while `AtlasFrame.name` is de-duplicated to
 * `idle`, `idle_2`. Looking a sprite up by name would hand the second `idle`
 * the first one's frame, writing `sprites/idle.png` twice and never writing
 * `sprites/idle_2.png` at all: the manifest would reference a file the archive
 * does not contain, and because the two frames are usually the same size the
 * size guard would not notice.
 *
 * The name check that remains is an assertion, not a recovery: it catches a
 * caller who filtered or re-ordered one list and not the other, and refuses to
 * write rather than guessing.
 */
function matchFrames(sprites: SpriteData[], frames: AtlasFrame[]): AtlasFrame[] {
  if (frames.length !== sprites.length) {
    throw new Error(
      `Manifest describes ${frames.length} frame(s) but ${sprites.length} sprite(s) were passed to exportArchive. ` +
        'Build the manifest from the same selected sprites you are exporting.',
    );
  }

  return sprites.map((sprite, index) => {
    const frame = frames[index];
    if (!frame) {
      throw new Error(`No manifest frame for sprite "${sprite.name}" at index ${index}.`);
    }
    if (!isFrameForSprite(frame, sprite)) {
      throw new Error(
        `Manifest frame ${index} is "${frame.name}" but sprite ${index} is "${sprite.name}". ` +
          'exportArchive pairs sprites and frames by position — pass the same sprites, in the same order, ' +
          'that buildManifest was given.',
      );
    }
    return frame;
  });
}

/**
 * A frame belongs to a sprite when it carries the sprite's name, or that name
 * with the `_2`, `_3` … suffix `buildManifest` appends to make names unique.
 * `baseFrameName` is shared with the builder so the two cannot drift.
 */
function isFrameForSprite(frame: AtlasFrame, sprite: SpriteData): boolean {
  const base = baseFrameName(sprite.name);
  if (frame.name === base) return true;
  return frame.name.startsWith(base) && /^_\d+$/.test(frame.name.slice(base.length));
}

// ── Canvas plumbing ───────────────────────────────────────────────────────

/** Render an alternative's pixels onto a canvas the scaler can consume. */
async function alternativeCanvas(alternative: SpriteAlternative | undefined): Promise<HTMLCanvasElement | null> {
  if (!alternative) return null;
  return toCanvas(alternative.bitmap, alternative.width, alternative.height);
}

/**
 * Coerce an `ImageBitmapSource` to an `HTMLCanvasElement`. The UI already holds
 * canvases (contracts.ts:48), so the common path is a no-op.
 */
export async function toCanvas(
  source: ImageBitmapSource,
  width: number,
  height: number,
): Promise<HTMLCanvasElement> {
  if (source instanceof HTMLCanvasElement) return source;

  if (source instanceof Blob) {
    const bitmap = await createImageBitmap(source);
    return drawToCanvas(bitmap, bitmap.width, bitmap.height);
  }

  if (source instanceof ImageData) {
    const canvas = createCanvas(source.width, source.height);
    context2d(canvas).putImageData(source, 0, 0);
    return canvas;
  }

  return drawToCanvas(source, width, height);
}

/** Read a canvas into the `PixelBuffer` the scaler operates on. */
export function readPixels(canvas: HTMLCanvasElement): PixelBuffer {
  const image = context2d(canvas).getImageData(0, 0, canvas.width, canvas.height);
  return { data: image.data, width: image.width, height: image.height };
}

/**
 * Write a `PixelBuffer` back onto a canvas so it can be PNG-encoded. Built via
 * `createImageData` rather than the `ImageData` constructor, which is fussy
 * about the buffer type the scaler returns.
 */
export function writePixels(buffer: PixelBuffer): HTMLCanvasElement {
  const canvas = createCanvas(Math.max(1, buffer.width), Math.max(1, buffer.height));
  const context = context2d(canvas);
  const image = context.createImageData(canvas.width, canvas.height);
  image.data.set(buffer.data);
  context.putImageData(image, 0, 0);
  return canvas;
}

function drawToCanvas(source: CanvasImageSource, width: number, height: number): HTMLCanvasElement {
  const canvas = createCanvas(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
  const context = context2d(canvas);
  context.imageSmoothingEnabled = false;
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('2D canvas context unavailable.');
  return context;
}

/** PNG bytes for a canvas, ready to be stored in an archive entry. */
export async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<ArrayBuffer> {
  return (await canvasToBlob(canvas)).arrayBuffer();
}

/** Promise wrapper around `canvas.toBlob`, PNG only. */
export function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Canvas toBlob failed; the sprite could not be encoded as PNG.'));
    }, 'image/png');
  });
}

function sameRect(a: { x: number; y: number; width: number; height: number }, b: typeof a): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function rectText(rect: { x: number; y: number; width: number; height: number }): string {
  return `${rect.width}x${rect.height}@${rect.x},${rect.y}`;
}
