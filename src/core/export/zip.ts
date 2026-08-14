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
import {
  CancelledError,
  DEFAULT_SLICE_MS,
  cropPixels,
  nowMs,
  yieldToHost,
  type CancelSignal,
  type PixelBuffer,
} from '../imageOps';
import {
  DEFAULT_ALPHA_THRESHOLD,
  activeAlternative,
  assertAtlasFits,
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
 * two exports of the same sprites would differ byte for byte.
 *
 * Midday on 1980-01-02 rather than the stroke of the 1980-01-01 DOS epoch: ZIP
 * stores local wall-clock time, so an instant right on the epoch falls *before*
 * it in any negative UTC offset and cannot be represented. Half a day of slack
 * covers every real timezone.
 */
const ARCHIVE_DATE = new Date(Date.UTC(1980, 0, 2, 12, 0, 0));

/**
 * Entry options for every file written.
 *
 * `createFolders: false` matters more than it looks: given `sprites/x.png`
 * JSZip helpfully adds a `sprites/` directory entry stamped with `new Date()`,
 * and that entry goes into the archive. Two exports of identical input more
 * than one DOS tick (2 s) apart would then differ byte for byte — invisible to
 * a determinism test that exports twice in the same millisecond, and fatal to
 * the reproducibility the manifest tests assert. Directory entries are optional
 * in ZIP; every extractor creates missing parents on its own.
 */
const ENTRY_OPTIONS = { date: ARCHIVE_DATE, createFolders: false } as const;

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
  /**
   * Cooperative cancel. Checked before each sprite and around compression; when
   * it flips the call rejects with `CancelledError` and no Blob is produced.
   */
  signal?: CancelSignal;
  /**
   * Progress in work units. `total` is `sprites.length + 1`: one unit per
   * sprite written, plus a final unit covering the atlas encode and the
   * archive's DEFLATE pass, during which `done` advances fractionally from
   * JSZip's own metadata. `done` never decreases and always reaches `total`.
   */
  onProgress?: (done: number, total: number) => void;
  /**
   * Milliseconds of work between yields to the host. Defaults to the pipeline's
   * `DEFAULT_SLICE_MS`; 0 yields after every sprite. Tests use this.
   */
  sliceMs?: number;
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
 *
 * Cancellable and observable (TARGET.md outcome 2). The per-sprite loop checks
 * the signal before each sprite, reports one progress unit after each, and
 * hands the event loop a turn once its time slice is spent — the same shape as
 * `imageOps.runInBands`, written out longhand here because each step awaits and
 * `runInBands` takes a synchronous one. Compression itself cannot be
 * interrupted (JSZip offers no abort), so it is bracketed instead: cancelled
 * before it starts it never runs, and cancelled during it the bytes are thrown
 * away rather than handed back. Either way no Blob reaches the caller, which is
 * what Cancel means to the person who pressed it.
 */
export async function exportArchive(input: ExportArchiveInput): Promise<Blob> {
  const { sprites, manifest, signal, onProgress } = input;
  const threshold = input.alphaThreshold ?? DEFAULT_ALPHA_THRESHOLD;
  const sliceMs = input.sliceMs ?? DEFAULT_SLICE_MS;

  // Validate before a single pixel is encoded. Putting this here rather than in
  // the caller means an invalid manifest cannot reach a user's disk by way of a
  // code path that forgot to check.
  assertValidManifest(manifest);
  assertScalePolicy(manifest, input.scale);
  // The schema bounds the atlas's shape, not its size. `createCanvas` below
  // allocates whatever the manifest asks for — `width × height × 4` bytes, plus
  // as much again to PNG-encode it — so a manifest declaring a 32768² atlas
  // would try for 4 GiB and take the tab down with it. `buildManifest` cannot
  // plan one that large; a hand-edited or third-party manifest can, and this is
  // the only thing standing between it and the allocator.
  assertAtlasFits(manifest.atlas, `The atlas "${manifest.atlas.file}" declared in manifest.json`);

  // One unit per sprite, plus one for packaging: atlas encode and DEFLATE.
  const total = sprites.length + 1;
  const report = monotonicProgress(total, onProgress);

  const zip = new JSZip();
  const frames = matchFrames(sprites, manifest.frames);
  const atlas = createCanvas(manifest.atlas.width, manifest.atlas.height);
  const atlasContext = context2d(atlas);
  let sliceStart = nowMs();

  for (let index = 0; index < sprites.length; index++) {
    throwIfExportCancelled(signal);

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
    zip.file(frame.file, await canvasToPngBytes(output), ENTRY_OPTIONS);
    atlasContext.drawImage(output, frame.frame.x, frame.frame.y, frame.frame.width, frame.frame.height);

    report(index + 1);
    if (nowMs() - sliceStart >= sliceMs) {
      await yieldToHost();
      sliceStart = nowMs();
    }
  }

  throwIfExportCancelled(signal);
  zip.file(manifest.atlas.file, await canvasToPngBytes(atlas), ENTRY_OPTIONS);
  zip.file(MANIFEST_ENTRY, serialiseManifest(manifest), ENTRY_OPTIONS);

  throwIfExportCancelled(signal);
  // Bytes in, bytes out. JSZip's Blob paths lean on `FileReader`, which the
  // browser has and node does not; going through an ArrayBuffer keeps the one
  // export routine runnable under test as well as in the page.
  const archive = await zip.generateAsync(
    {
      type: 'arraybuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    },
    // JSZip reports 0–100 across the whole archive; fold it into the last unit.
    (metadata) => report(sprites.length + clampRatio(metadata.percent / 100)),
  );

  // A cancel that arrived mid-DEFLATE could not stop the work, but it can still
  // stop the download.
  throwIfExportCancelled(signal);
  report(total);
  return new Blob([archive], { type: 'application/zip' });
}

/**
 * Named apart from `imageOps.throwIfCancelled`, which takes a whole
 * `PassContext`: this one works off a bare signal and carries an export-shaped
 * message, so the status bar can say what was stopped.
 */
function throwIfExportCancelled(signal: CancelSignal | undefined): void {
  if (signal?.cancelled) throw new CancelledError('Export cancelled');
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Wraps the caller's callback so `done` can never go backwards and never
 * overshoots `total`. JSZip's percentages are monotonic in practice; a progress
 * bar that jitters because they were not is not worth the risk.
 */
function monotonicProgress(
  total: number,
  onProgress: ((done: number, total: number) => void) | undefined,
): (done: number) => void {
  if (!onProgress) return () => {};
  let high = 0;
  return (done: number) => {
    const next = Math.min(total, Math.max(high, done));
    high = next;
    onProgress(next, total);
  };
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
