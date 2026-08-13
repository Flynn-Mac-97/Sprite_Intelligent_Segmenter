/**
 * Export, as a cancellable job with progress.
 *
 * Export used to be three unyielded pixel passes on the main thread behind a
 * button that gave no sign it was working and could not be stopped: a scan of
 * every sprite to resolve `auto` scaling, a *second* read of every sprite
 * inside `buildManifest` to compute trim boxes, and then the archive itself.
 * On a large sheet that is a frozen tab, which TARGET.md outcome 2 forbids
 * ("no task over 50 ms", "progress every 500 ms, cancel within 200 ms").
 *
 * Two things fix it here. The measure pass runs in time-sliced bands with a
 * cancel check between each, in the same shape as `imageOps.runInBands` — but
 * async, because turning an alternative into a canvas may await. And the pixels
 * it reads are handed to `buildManifest` through `ManifestSpriteInput.pixels`,
 * which exists exactly so the builder does not read them a second time.
 *
 * The archive was the third pass and, until the export workstream reworked
 * `core/export/zip`, the only opaque one: a single `await` covering every
 * getImageData, cropPixels, scaleNearest, PNG encode, atlas drawImage and a
 * DEFLATE-6 `generateAsync`. The bar held at 75 % through all of it and Cancel
 * could only apologise. `exportArchive` now takes the same `CancelSignal` this
 * module already carries and an `onProgress(done, total)` in work units — one
 * per sprite written, plus a final unit for the atlas encode and the DEFLATE
 * pass, which advances fractionally from JSZip's own metadata — and yields
 * between sprites.
 *
 * So all three phases report and all three can be stopped, and there is no
 * "this step cannot be interrupted" state left anywhere in the UI. The three
 * phase shares below are the only thing this module still has to decide.
 */
import type { ProcessingOptions, SpriteData } from '../core/contracts';
import {
  CancelledError,
  DEFAULT_SLICE_MS,
  type CancelSignal,
  type PixelBuffer,
} from '../core/imageOps';
import {
  buildManifest,
  type AtlasManifest,
  type ManifestSource,
  type ManifestSpriteInput,
} from '../core/manifest/build';
import { exportArchive, readPixels, toCanvas } from '../core/export/zip';
import { resolveExportScale } from '../core/processors/scaler';
import { activeAlternative } from './sprites';

/** Fractions of the whole job each phase is worth, for one honest progress bar. */
const MEASURE_SHARE = 0.6;
const MANIFEST_SHARE = 0.15;
/** What is left for the archive: 0.75 → 1. */
const ARCHIVE_SHARE = 1 - MEASURE_SHARE - MANIFEST_SHARE;

export interface ExportProgress {
  ratio: number;
  message: string;
}

export interface ExportInput {
  sprites: SpriteData[];
  source: ManifestSource;
  options: ProcessingOptions;
  signal: CancelSignal;
  onProgress: (progress: ExportProgress) => void;
}

export interface ExportResult {
  blob: Blob;
  manifest: AtlasManifest;
}

/**
 * Hand the thread back for one task.
 *
 * `setTimeout(0)` is the obvious way and the wrong one: browsers clamp nested
 * timers to ~4 ms, and a tab that is not visible to ~1000 ms — so an export
 * that yields once per band took a second per band with the window in the
 * background, while every individual task stayed comfortably short. A
 * `MessageChannel` message is a real task with no clamp, which is why the React
 * scheduler uses one.
 */
function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(undefined);
  });
}

function scaledSize(width: number, height: number, scale: number): { width: number; height: number } {
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export async function runExport(input: ExportInput): Promise<ExportResult> {
  const { sprites, signal, onProgress } = input;
  const entries: ManifestSpriteInput[] = [];

  // ── 1. Measure: one read per sprite, sliced ────────────────────────────
  let index = 0;
  while (index < sprites.length) {
    const sliceStart = performance.now();
    while (index < sprites.length && performance.now() - sliceStart < DEFAULT_SLICE_MS) {
      if (signal.cancelled) throw new CancelledError('Export cancelled');
      const sprite = sprites[index];
      if (!sprite) {
        index += 1;
        continue;
      }
      const alternative = activeAlternative(sprite);
      // The pipeline's own buffer type: `readPixels` returns it and
      // `ManifestSpriteInput.pixels` accepts it structurally, so the manifest
      // builder never reads these pixels a second time.
      let pixels: PixelBuffer | null = null;
      let scale = input.options.exportScale === 'auto' ? 1 : input.options.exportScale;
      let width = alternative?.width ?? sprite.region.width;
      let height = alternative?.height ?? sprite.region.height;

      if (alternative) {
        const canvas = await toCanvas(alternative.bitmap, alternative.width, alternative.height);
        pixels = readPixels(canvas);
        width = alternative.width;
        height = alternative.height;
        // `auto` is a per-sprite decision made from the pixels; taking it here
        // means the manifest and the archive share one answer, and the pixels
        // that produced it are reused rather than read again.
        scale = resolveExportScale(pixels, input.options.exportScale);
      }

      entries.push({
        sprite,
        scale,
        size: scaledSize(width, height, scale),
        pixels,
        sourceHash: input.source.hash,
      });
      index += 1;
      // One tick per sprite, not one per band: a band is however many sprites
      // fit in 8 ms, so on a heavy sheet the bar could sit still through a
      // single sprite and on a light one jump eight at a time. The count in
      // the message is the count of sprites actually read.
      onProgress({
        ratio: (index / Math.max(1, sprites.length)) * MEASURE_SHARE,
        message: `Measuring sprites (${index}/${sprites.length})`,
      });
    }
    await yieldToBrowser();
  }

  // ── 2. Manifest ────────────────────────────────────────────────────────
  if (signal.cancelled) throw new CancelledError('Export cancelled');
  onProgress({ ratio: MEASURE_SHARE, message: 'Building manifest' });
  await yieldToBrowser();
  const manifest = await buildManifest({
    sprites: entries,
    source: input.source,
    options: input.options,
    scale: input.options.exportScale,
  });

  // ── 3. Archive ─────────────────────────────────────────────────────────
  // The signal goes straight in, so a cancel between two sprites, or either
  // side of the DEFLATE pass, rejects with the same `CancelledError` the
  // measure pass throws and `App` already handles. The unit ticks come back out
  // as the last quarter of the bar.
  if (signal.cancelled) throw new CancelledError('Export cancelled');
  onProgress({
    ratio: MEASURE_SHARE + MANIFEST_SHARE,
    message: `Writing ${sprites.length} PNG${sprites.length === 1 ? '' : 's'}, the atlas and manifest.json`,
  });
  await yieldToBrowser();
  const blob = await exportArchive({
    sprites,
    manifest,
    scale: input.options.exportScale,
    signal,
    onProgress: (done, total) => {
      // `total` is one unit per sprite plus one for the atlas encode and the
      // DEFLATE pass, and `done` runs fractionally through that last unit —
      // so the message names the sprite while sprites are being written and
      // names the compression once they are done.
      const written = Math.min(Math.floor(done), sprites.length);
      onProgress({
        ratio: MEASURE_SHARE + MANIFEST_SHARE + (done / Math.max(1, total)) * ARCHIVE_SHARE,
        message:
          written < sprites.length
            ? `Writing PNGs (${written}/${sprites.length})`
            : 'Packing the atlas and compressing',
      });
    },
  });

  onProgress({ ratio: 1, message: 'Archive ready' });
  return { blob, manifest };
}
