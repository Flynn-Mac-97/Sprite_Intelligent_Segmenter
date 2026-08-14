/**
 * Main-thread client for the pipeline worker.
 *
 * The UI never runs a pixel loop: it hands over an `ImageBitmap`, streams
 * progress, and can cancel. One job is in flight at a time — starting a new
 * analysis cancels the previous one, and `cancel()` settles the promise
 * immediately rather than waiting for the worker to notice (TARGET.md
 * outcome 2: cancel effective within 200 ms).
 */

import type {
  AnalyzeRequest,
  AnalyzeResult,
  CancelRequest,
  PipelineStage,
  ProcessingOptions,
  WorkerResponse,
} from './contracts';

export interface AnalyzeProgress {
  stage: PipelineStage;
  /** 0–1 across the whole job, monotonically non-decreasing. */
  ratio: number;
}

export interface AnalyzeHandle {
  /** Resolves with the worker result, or rejects with an `AbortError`. */
  result: Promise<AnalyzeResult>;
  cancel(): void;
}

interface PendingJob {
  id: string;
  resolve: (value: AnalyzeResult) => void;
  reject: (reason: unknown) => void;
  onProgress: (progress: AnalyzeProgress) => void;
  lastRatio: number;
}

let worker: Worker | null = null;
let pending: PendingJob | null = null;
let jobCounter = 0;

/**
 * Starts an analysis.
 *
 * The caller keeps its `bitmap` — the UI needs it to re-crop hand-edited
 * regions (`ui/dispatch.ts`), so detaching it would cost outcome 1's "fixable
 * in-app". Getting it to the worker without detaching it and without blocking
 * the main thread is the whole problem here, measured in Chrome on a 4096²
 * sheet:
 *
 *   postMessage(bitmap)                     51–68 ms blocked  (structured clone)
 *   postMessage(bitmap, [bitmap])            0.1 ms           but detaches it
 *   createImageBitmap(bitmap) + transfer      14–20 ms        the copy materialises
 *                                                             inside postMessage
 *   createImageBitmap(blob)   + transfer       0.3 ms         47 ms decode, off-thread
 *
 * So the worker gets its *own* bitmap, decoded from `source` when the caller
 * can supply the encoded bytes and copied from the bitmap when it cannot, and
 * that one is transferred. Decoding a second time sounds wasteful and is the
 * cheapest of the four: the decode happens off the main thread, which is the
 * only thread anyone can feel.
 *
 * @param source Encoded bytes of the same image, if the caller still has them.
 *               Optional purely so existing callers keep working; passing it
 *               takes the blocking cost from ~14 ms to ~0.3 ms.
 */
export function analyze(
  bitmap: ImageBitmap,
  options: ProcessingOptions,
  onProgress: (progress: AnalyzeProgress) => void,
  source?: Blob,
): AnalyzeHandle {
  const jobId = `job-${++jobCounter}-${Date.now().toString(36)}`;

  // Only one job at a time: the previous one loses its claim on the worker.
  abortPending();

  const instance = ensureWorker();

  let resolve!: (value: AnalyzeResult) => void;
  let reject!: (reason: unknown) => void;
  const result = new Promise<AnalyzeResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const job: PendingJob = { id: jobId, resolve, reject, onProgress, lastRatio: 0 };
  pending = job;

  void (async () => {
    let owned: ImageBitmap;
    try {
      owned = await createImageBitmap(source ?? bitmap);
    } catch (cause) {
      if (pending === job) {
        pending = null;
        job.reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
      return;
    }
    // Cancelled or superseded while the decode was in flight.
    if (pending !== job) {
      owned.close();
      return;
    }
    const request: AnalyzeRequest = { type: 'analyze', jobId, bitmap: owned, options };
    instance.postMessage(request, [owned]);
  })();

  return {
    result,
    cancel: () => {
      if (pending?.id === jobId) abortPending();
    },
  };
}

/** Terminates the worker and rejects anything in flight. Safe to call twice. */
export function disposePipelineWorker(): void {
  abortPending();
  worker?.terminate();
  worker = null;
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const instance = new Worker(new URL('./pipeline.worker.ts', import.meta.url), {
    type: 'module',
  });
  instance.onmessage = (event: MessageEvent<WorkerResponse>) => handleMessage(event.data);
  instance.onerror = (event: ErrorEvent) => {
    const job = pending;
    pending = null;
    // A worker that threw at the top level will not recover; rebuild it lazily.
    instance.terminate();
    if (worker === instance) worker = null;
    job?.reject(new Error(event.message || 'Pipeline worker failed.'));
  };
  worker = instance;
  return instance;
}

function handleMessage(message: WorkerResponse): void {
  const job = pending;
  if (!job || job.id !== message.jobId) {
    discard(message);
    return;
  }

  switch (message.type) {
    case 'progress': {
      // Defensive: the UI should never see a ratio go backwards.
      const ratio = Math.max(job.lastRatio, Math.min(1, message.ratio));
      job.lastRatio = ratio;
      job.onProgress({ stage: message.stage, ratio });
      return;
    }
    case 'result':
      pending = null;
      job.resolve(message);
      return;
    case 'cancelled':
      pending = null;
      job.reject(abortError());
      return;
    case 'error':
      pending = null;
      job.reject(new Error(message.message));
      return;
  }
}

/** Rejects the in-flight job now and tells the worker to stop burning cycles. */
function abortPending(): void {
  const job = pending;
  if (!job) return;
  pending = null;
  job.reject(abortError());
  const cancel: CancelRequest = { type: 'cancel', jobId: job.id };
  worker?.postMessage(cancel);
}

/** A result that arrived after its job was abandoned still owns GPU memory. */
function discard(message: WorkerResponse): void {
  if (message.type !== 'result') return;
  for (const crop of message.crops) crop.close();
  message.preview.close();
}

function abortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Analysis cancelled', 'AbortError');
  }
  const error = new Error('Analysis cancelled');
  error.name = 'AbortError';
  return error;
}
