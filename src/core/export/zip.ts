/**
 * Archive export (TARGET.md outcome 1).
 *
 * Writes the deliverable a tools engineer receives: one PNG per selected sprite
 * under `sprites/`, plus the `manifest.json` that describes them. The archive
 * and the manifest are produced from the same numbers, so `frames[].file` names
 * an entry that exists and `frames[].size` is the size that entry really has —
 * the two invariants `tools/reference-adapter.mjs` re-checks from the outside.
 *
 * Browser-only module: it uses DOM canvases and `Blob`. The worker builds
 * manifests (see `../manifest/build.ts`), never archives.
 */

import JSZip from 'jszip';
import type { ManifestFrame, SpriteAlternative, SpriteData, SpriteManifest } from '../contracts';
import type { PixelBuffer } from '../imageOps';
import { activeAlternative, baseFrameName, scaledSize, serialiseManifest } from '../manifest/build';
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
  manifest: SpriteManifest;
  /**
   * Export scale policy, used only as a fallback: a frame that already records
   * a `scale` wins, because the manifest is the contract and its `size` must
   * keep matching the PNG.
   */
  scale: number | 'auto';
}

export interface ExportPlanEntry {
  /** Nearest-neighbour factor resolved for this sprite. */
  scale: number;
  /** Pixel size the sprite will be written at. */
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
 * Every sprite is written at the path its manifest frame declares, so an
 * importer can resolve `frames[].file` without guessing at a naming rule.
 */
export async function exportArchive(input: ExportArchiveInput): Promise<Blob> {
  const { sprites, manifest, scale } = input;

  // Validate before a single pixel is encoded. Putting this here rather than in
  // the caller means an invalid manifest cannot reach a user's disk by way of a
  // code path that forgot to check.
  assertValidManifest(manifest);

  const zip = new JSZip();
  const frames = matchFrames(sprites, manifest.frames);

  for (let index = 0; index < sprites.length; index++) {
    const sprite = sprites[index];
    const frame = frames[index];
    if (!sprite || !frame) {
      throw new Error(`No manifest frame for sprite at index ${index}; the archive would be missing a PNG.`);
    }

    const canvas = await alternativeCanvas(activeAlternative(sprite));
    if (!canvas) {
      throw new Error(`Sprite "${sprite.name}" has no pixels to export.`);
    }

    // The frame's own scale wins: the manifest is the contract and its `size`
    // has to keep matching the PNG. `scale` only covers a sprite the manifest
    // planned without one.
    let resolved = frame.scale;
    let pixels: PixelBuffer | null = null;
    if (!(resolved > 0)) {
      pixels = readPixels(canvas);
      resolved = resolveExportScale(pixels, scale);
    }

    const output = resolved === 1 ? canvas : writePixels(scaleNearest(pixels ?? readPixels(canvas), resolved));
    if (output.width !== frame.size.width || output.height !== frame.size.height) {
      throw new Error(
        `Sprite "${sprite.name}" exports at ${output.width}x${output.height} but its manifest frame ` +
          `declares ${frame.size.width}x${frame.size.height}. Build the manifest from the same export plan ` +
          '(see resolveExportPlan) so size and pixels cannot disagree.',
      );
    }

    zip.file(frame.file, await canvasToPngBytes(output), { date: ARCHIVE_DATE });
  }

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
 * Pair sprites with their frames.
 *
 * Position is the ONLY pairing key: `buildManifest` emits one frame per input
 * sprite in order, so `frames[i]` describes `sprites[i]`. Names cannot be used,
 * even as a fallback — `SpriteData.name` is not unique (two animation frames
 * called `idle` are ordinary) while `ManifestFrame.name` is de-duplicated to
 * `idle`, `idle_2`. Looking a sprite up by name would hand the second `idle`
 * the first one's frame, writing `sprites/idle.png` twice and never writing
 * `sprites/idle_2.png` at all: the manifest would reference a file the archive
 * does not contain, and because the two frames are usually the same size the
 * size guard below would not notice.
 *
 * The name check that remains is an assertion, not a recovery: it catches a
 * caller who filtered or re-ordered one list and not the other, and refuses to
 * write rather than guessing.
 */
function matchFrames(sprites: SpriteData[], frames: ManifestFrame[]): ManifestFrame[] {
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
function isFrameForSprite(frame: ManifestFrame, sprite: SpriteData): boolean {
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
