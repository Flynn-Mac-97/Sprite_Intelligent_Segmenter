/**
 * Pipeline worker — the only place a per-pixel loop is allowed to run.
 *
 * Protocol: `WorkerRequest` in, `WorkerResponse` out (see `contracts.ts`).
 * One analyse job runs at a time; a second request cancels the running job and
 * starts once it has unwound, so two jobs never share the heap.
 *
 * TARGET.md outcome 2 budget, on a 4096×4096 sheet: run ≤20 s, no task over
 * 50 ms, progress at least every 500 ms, cancel effective within 200 ms. Every
 * pass below is banded and yields between bands, which is what lets the cancel
 * message get delivered at all — a synchronous worker cannot be interrupted.
 */

import type {
  AnalyzeRequest,
  AnalyzeResult,
  PipelineStage,
  ProcessingOptions,
  SpriteRegion,
  WorkerRequest,
  WorkerResponse,
} from './contracts';
import {
  type PassContext,
  type PixelBuffer,
  type RgbColor,
  DEFAULT_SLICE_MS,
  bitmapFromPixels,
  cropPixels,
  isCancelled,
  nowMs,
  pixelsFromBitmap,
  squareCropPixels,
  throwIfCancelled,
  yieldToHost,
} from './imageOps';
import { removeBackground, sampleBackgroundColor } from './processors/bgRemover';
import { sliceSprites } from './processors/slicer';

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;

// Global ratio boundaries per stage. Weighted by measured cost on a 4096²
// sheet: raster read and sampling are cheap, background removal dominates.
const STAGE_BOUNDS: Record<PipelineStage, [number, number]> = {
  sampling: [0, 0.08],
  'removing-bg': [0.08, 0.58],
  slicing: [0.58, 0.86],
  cropping: [0.86, 1],
};

/** Progress is throttled to this cadence — far inside the 500 ms floor. */
const PROGRESS_INTERVAL_MS = 80;

interface Job {
  readonly id: string;
  cancelled: boolean;
}

let active: Job | null = null;
let queued: AnalyzeRequest | null = null;

scope.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.type === 'cancel') {
    if (active && active.id === request.jobId) active.cancelled = true;
    if (queued && queued.jobId === request.jobId) {
      queued.bitmap.close();
      queued = null;
    }
    return;
  }

  if (request.type !== 'analyze') return;

  if (active) {
    // Serialise: let the running job unwind before the new one allocates.
    active.cancelled = true;
    if (queued) queued.bitmap.close();
    queued = request;
    return;
  }

  void runJob(request);
});

async function runJob(request: AnalyzeRequest): Promise<void> {
  const job: Job = { id: request.jobId, cancelled: false };
  active = job;
  try {
    await analyze(request, job);
  } catch (error) {
    if (isCancelled(error)) {
      post({ type: 'cancelled', jobId: job.id });
    } else {
      post({
        type: 'error',
        jobId: job.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    request.bitmap.close();
    active = null;
    const next = queued;
    queued = null;
    if (next) void runJob(next);
  }
}

/** sample → background removal → slice → per-region crop. */
async function analyze(request: AnalyzeRequest, job: Job): Promise<void> {
  const started = nowMs();
  const options = request.options;
  const signal = { get cancelled() { return job.cancelled; } };

  let lastRatio = 0;
  let lastPost = 0;
  let lastStage: PipelineStage | null = null;

  const report = (stage: PipelineStage, ratio: number): void => {
    const [start, end] = STAGE_BOUNDS[stage];
    const clamped = ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
    // `Math.max` is what makes the published ratio monotonic even though each
    // pass reports its own local 0–1.
    const global = Math.max(lastRatio, start + (end - start) * clamped);
    const now = nowMs();
    const stageChanged = stage !== lastStage;
    if (!stageChanged && global < 1 && now - lastPost < PROGRESS_INTERVAL_MS) return;
    lastRatio = global;
    lastPost = now;
    lastStage = stage;
    post({ type: 'progress', jobId: job.id, stage, ratio: global });
  };

  const contextFor = (stage: PipelineStage): PassContext => ({
    signal,
    onProgress: (ratio) => report(stage, ratio),
  });

  // ── 1. Rasterise and sample ─────────────────────────────────────────
  report('sampling', 0);
  const raw = await pixelsFromBitmap(request.bitmap, {
    signal,
    // Leave the last tenth of the stage for the corner sampling below.
    onProgress: (ratio) => report('sampling', ratio * 0.9),
  });
  const background = sampleBackgroundColor(raw);
  report('sampling', 1);

  // ── 2. Background removal ───────────────────────────────────────────
  // Square-crop mode still runs the full user tolerance for accurate region
  // detection, but skips edge-trim and inner-stroke: the crop composites from
  // `raw`, using the cleaned alpha only as a mask.
  const cleaned = await removeBackground(
    raw,
    {
      tolerance: options.backgroundTolerance,
      edgeTrim: options.squareCropMode ? 0 : options.edgeTrim,
      innerStroke: options.squareCropMode ? 0 : options.innerStroke,
      removeEnclosedBackground: options.squareCropMode ? false : options.removeEnclosedBackground,
      background,
    },
    contextFor('removing-bg'),
  );

  // ── 3. Slice ────────────────────────────────────────────────────────
  const regions = await sliceSprites(
    cleaned,
    {
      minSpriteSize: options.minSpriteSize,
      mergeGap: options.mergeGap,
      padding: options.padding,
    },
    contextFor('slicing'),
  );

  // ── 4. Per-region crops ─────────────────────────────────────────────
  // One region per turn, with the rasterisation itself banded: a sheet holding
  // a single sprite makes one crop as large as the whole image, so "per region"
  // is not on its own a small enough unit of work.
  const crops: ImageBitmap[] = [];
  let preview: ImageBitmap | null = null;
  // The rasteriser gets the cancel flag but not the progress callback — the
  // loop below owns the stage ratio, so an inner pass cannot jump it to 1.
  const rasterContext: PassContext = { signal };
  const cropProgress = contextFor('cropping').onProgress;
  try {
    let sliceStart = nowMs();
    // The preview is the largest single raster, so it gets the last share.
    const steps = regions.length + 1;
    for (let index = 0; index < regions.length; index++) {
      throwIfCancelled(rasterContext);
      const region = regions[index];
      if (!region) continue;
      const pixels = cropRegion(raw, cleaned, region, background, options);
      crops.push(await bitmapFromPixels(pixels, rasterContext));
      cropProgress?.((index + 1) / steps);
      if (nowMs() - sliceStart >= DEFAULT_SLICE_MS) {
        await yieldToHost();
        sliceStart = nowMs();
      }
    }

    preview = await bitmapFromPixels(cleaned, rasterContext);
    report('cropping', 1);

    const result: AnalyzeResult = {
      type: 'result',
      jobId: job.id,
      regions,
      crops,
      preview,
      background,
      elapsedMs: Math.round(nowMs() - started),
    };
    scope.postMessage(result, [preview, ...crops]);
  } catch (error) {
    // Never leak bitmaps on a cancel or a mid-crop failure.
    for (const crop of crops) crop.close();
    preview?.close();
    throw error;
  }
}

function cropRegion(
  raw: PixelBuffer,
  cleaned: PixelBuffer,
  region: SpriteRegion,
  background: RgbColor,
  options: ProcessingOptions,
): PixelBuffer {
  if (options.squareCropMode) {
    return squareCropPixels(raw, cleaned, region, background);
  }
  return cropPixels(cleaned, region.x, region.y, region.width, region.height);
}

function post(message: WorkerResponse): void {
  scope.postMessage(message);
}
