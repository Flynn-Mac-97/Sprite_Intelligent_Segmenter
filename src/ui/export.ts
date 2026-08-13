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
 * The archive pass itself lives in `core/export/zip` and is not ours to slice.
 * It is one `await` — every getImageData, cropPixels, unbanded scaleNearest,
 * PNG encode, atlas drawImage and a DEFLATE-6 `generateAsync`, on the main
 * thread — and from out here nothing can be seen inside it or stopped once it
 * starts. So this module tells the truth about that instead of pretending:
 * every progress tick carries `cancellable`, which goes false the moment the
 * archive begins, and the status bar disables Cancel with the reason rather
 * than leaving a lit button that does nothing.
 *
 * What would fix it properly is a signature change in `core/export/zip`:
 *
 *   exportArchive({ sprites, manifest, scale, alphaThreshold,
 *                   signal?: CancelSignal,
 *                   onProgress?: (done: number, total: number) => void })
 *
 * — a `signal.cancelled` check between sprites in the per-sprite loop and
 * before `generateAsync`, one `onProgress(i, n)` per sprite written, and
 * JSZip's own `generateAsync(options, onUpdate)` metadata forwarded through
 * it. That is the export workstream's file, not this one's.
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

export interface ExportProgress {
  ratio: number;
  message: string;
  /**
   * Whether Cancel can still stop the job at this point. False once the
   * archive pass has begun: `exportArchive` takes no signal, so the run is
   * already committed and a live Cancel button would be lying.
   */
  cancellable: boolean;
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
        cancellable: true,
      });
    }
    await yieldToBrowser();
  }

  // ── 2. Manifest ────────────────────────────────────────────────────────
  if (signal.cancelled) throw new CancelledError('Export cancelled');
  onProgress({ ratio: MEASURE_SHARE, message: 'Building manifest', cancellable: true });
  await yieldToBrowser();
  const manifest = await buildManifest({
    sprites: entries,
    source: input.source,
    options: input.options,
    scale: input.options.exportScale,
  });

  // ── 3. Archive ─────────────────────────────────────────────────────────
  // The last point a cancel can be honoured. Everything after this is inside
  // one `await` we cannot see into, so the tick that announces it is also the
  // tick that withdraws Cancel.
  if (signal.cancelled) throw new CancelledError('Export cancelled');
  onProgress({
    ratio: MEASURE_SHARE + MANIFEST_SHARE,
    message: `Writing ${sprites.length} PNG${sprites.length === 1 ? '' : 's'}, the atlas and manifest.json`,
    cancellable: false,
  });
  await yieldToBrowser();
  const blob = await exportArchive({
    sprites,
    manifest,
    scale: input.options.exportScale,
  });

  onProgress({ ratio: 1, message: 'Archive ready', cancellable: true });
  return { blob, manifest };
}
