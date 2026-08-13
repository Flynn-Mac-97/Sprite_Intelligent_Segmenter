/**
 * TARGET.md outcome 2's four numeric budgets, on the 4096×4096 reference sheet.
 *
 *   total run          ≤ 20 000 ms
 *   longest single task ≤    50 ms   (nothing may block the loop longer)
 *   progress interval   ≤   500 ms   (the status bar promises a tick this often)
 *   cancel latency      ≤   200 ms
 *
 * Until now those four numbers existed only in a comment in `imageOps.ts`.
 *
 * ── What this file measures, and what it does not ────────────────────────
 *
 * This is the HEADLESS SUBSET of the reference run. It drives the two passes
 * that own effectively all of the pixel work — `removeBackground` and
 * `sliceSprites` — through their real chunking and cancellation context. Those
 * are pure functions over a `{data,width,height}` buffer, which is exactly why
 * they can be timed truthfully with no DOM.
 *
 * NOT covered here, because each needs a browser and is therefore a manual or
 * browser-runner check, not a claim of this suite:
 *   - decoding the PNG into an `ImageBitmap` (`createImageBitmap`);
 *   - `pixelsFromBitmap` / `bitmapFromPixels` — the `OffscreenCanvas` read-back
 *     and write-out around these passes;
 *   - per-region cropping and the preview rasterisation the worker returns;
 *   - `analyze().cancel()` in `pipelineClient.ts`, which settles the caller's
 *     promise without waiting for worker teardown — a `Worker` is required to
 *     observe it. The cancellation *the worker cooperates with* is the one
 *     measured below.
 * A green run here therefore means "the pixel core fits the budgets", not "the
 * shipped app does". The remainder is the browser's own decode and raster cost.
 *
 * ── Why the thresholds are the contract numbers ──────────────────────────
 *
 * The assertions below are TARGET.md's published limits, not a multiple of what
 * this machine happens to do. A slower CI box is allowed to be slower; it is
 * not allowed to breach the budget the product promises. Each assertion logs
 * its measured value and margin so a run that is drifting toward a limit is
 * visible before it fails.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_OPTIONS } from '../src/core/contracts';
import {
  DEFAULT_SLICE_MS,
  isCancelled,
  nowMs,
  yieldToHost,
  type PixelBuffer,
} from '../src/core/imageOps';
import { removeBackground } from '../src/core/processors/bgRemover';
import { sliceSprites } from '../src/core/processors/slicer';
import { REFERENCE_REGIONS, REFERENCE_SIDE, referenceSheet } from './support/referenceSheet';

/** TARGET.md, acceptance matrix row 2 ("Pass" column). */
const BUDGET = {
  totalMs: 20_000,
  taskMs: 50,
  progressMs: 500,
  cancelMs: 200,
} as const;

const REMOVAL_OPTIONS = {
  tolerance: DEFAULT_OPTIONS.backgroundTolerance,
  edgeTrim: DEFAULT_OPTIONS.edgeTrim,
  innerStroke: DEFAULT_OPTIONS.innerStroke,
  removeEnclosedBackground: DEFAULT_OPTIONS.removeEnclosedBackground,
};

const SLICE_OPTIONS = {
  minSpriteSize: DEFAULT_OPTIONS.minSpriteSize,
  mergeGap: DEFAULT_OPTIONS.mergeGap,
  padding: DEFAULT_OPTIONS.padding,
};

interface HeartbeatReport {
  worstMs: number;
  where: string;
  /** Beats observed. Zero means the instrument never ran and is worthless. */
  fires: number;
  /**
   * Share of the run that lies before the last beat. A blocking task after the
   * pass's final yield is time no beat witnessed; if that share is large the
   * interior distribution below cannot be trusted, whatever `worstMs` says.
   */
  witnessed: number;
}

interface Heartbeat {
  stop(): Promise<HeartbeatReport>;
}

/**
 * A 1 ms timer that can only fire when the loop is free, so the largest gap
 * between two beats is the longest task that ran between them. This is the
 * headless equivalent of a long-task observer: a pass that stops yielding shows
 * up here as a single gap the size of the work it did.
 *
 * `where()` is sampled when a new worst gap is seen, so a breach names the
 * point in the run that blocked rather than just the number.
 *
 * The instrument is blind in exactly one place, and `stop()` closes it: the
 * work a run does *after* its final yield gets no beat, because `clearInterval`
 * would otherwise run in the microtask that follows the last `await`. So the
 * tail is measured directly — not inferred from a beat that may never come —
 * and folded into the worst gap; the two event-loop turns after that give a
 * beat which still can fire the chance to, before the timer is torn down.
 * Without this a run whose last task is its longest reports the second longest.
 */
function startHeartbeat(where: () => string): Heartbeat {
  const startedAt = nowMs();
  let last = startedAt;
  let worst = 0;
  let worstWhere = 'no beat was ever slower than the run tail';
  let fires = 0;
  const timer = setInterval(() => {
    const now = nowMs();
    fires++;
    const gap = now - last;
    if (gap > worst) {
      worst = gap;
      worstWhere = where();
    }
    last = now;
  }, 1);

  return {
    async stop() {
      const endedAt = nowMs();
      const tailMs = endedAt - last;
      const lastBeatAt = last;
      if (tailMs > worst) {
        worst = tailMs;
        worstWhere = `${where()} — after the final yield, seen only by stop()`;
      }
      await yieldToHost();
      await yieldToHost();
      clearInterval(timer);
      const elapsed = Math.max(1e-6, endedAt - startedAt);
      return {
        worstMs: worst,
        where: worstWhere,
        fires,
        witnessed: fires === 0 ? 0 : (lastBeatAt - startedAt) / elapsed,
      };
    },
  };
}

/** Largest interval between consecutive marks, including the two open ends. */
function widestGap(from: number, marks: readonly number[], to: number): number {
  let worst = 0;
  let previous = from;
  for (const mark of marks) {
    if (mark - previous > worst) worst = mark - previous;
    previous = mark;
  }
  return Math.max(worst, to - previous);
}

/** Anything past this much of its budget is one slower machine from failing. */
const CROWDED = 0.75;

function report(name: string, measured: number, limit: number): void {
  const ratio = measured / limit;
  const used = `${(ratio * 100).toFixed(1)}% used`;
  const line = `  ${name.padEnd(22)} ${measured.toFixed(1).padStart(9)} ms  /  ${String(limit).padStart(6)} ms budget  (${used})`;
  if (ratio > CROWDED) console.warn(`${line}  ← thin margin`);
  else console.log(line);
}

describe(`performance budgets on the ${REFERENCE_SIDE}² reference sheet`, () => {
  let sheet: PixelBuffer;

  beforeAll(() => {
    // Built once: the passes below never write to their input.
    sheet = referenceSheet();
  }, 120_000);

  it(
    'removes the background and slices inside the total, task and progress budgets',
    async () => {
      const marks: number[] = [];
      let pass = 'removeBackground';
      let ratio = 0;
      const onProgress = (value: number): void => {
        ratio = value;
        marks.push(nowMs());
      };

      const heartbeat = startHeartbeat(() => `${pass} at ratio ${ratio.toFixed(3)}`);
      const started = nowMs();

      const cleaned = await removeBackground(sheet, REMOVAL_OPTIONS, { onProgress });
      pass = 'sliceSprites';
      ratio = 0;
      const regions = await sliceSprites(cleaned, SLICE_OPTIONS, { onProgress });

      const finished = nowMs();
      const longestTask = await heartbeat.stop();
      const totalMs = finished - started;
      const widestProgressGapMs = widestGap(started, marks, finished);

      // The run has to be the real one: a shortcut that skipped the sheet would
      // be very fast and very meaningless.
      expect(regions).toHaveLength(REFERENCE_REGIONS);
      expect(marks.length).toBeGreaterThan(100);

      // The instrument, before the numbers it produced are believed. A 1 ms
      // interval cannot fire faster than the pass yields (every DEFAULT_SLICE_MS
      // of work), so a low beat count is expected; time the instrument never
      // saw is not.
      expect(longestTask.fires, 'the heartbeat never fired — nothing below is measured').toBeGreaterThan(0);
      expect(
        longestTask.witnessed,
        `the heartbeat witnessed only ${(longestTask.witnessed * 100).toFixed(1)}% of the run, so the task distribution is unproven`,
      ).toBeGreaterThanOrEqual(0.9);

      report('total run', totalMs, BUDGET.totalMs);
      report('longest task', longestTask.worstMs, BUDGET.taskMs);
      report('widest progress gap', widestProgressGapMs, BUDGET.progressMs);
      console.log(
        `  longest task landed in ${longestTask.where}\n` +
          `  instrument: ${longestTask.fires} beats, ${(longestTask.witnessed * 100).toFixed(1)}% of wall clock witnessed`,
      );

      expect(totalMs, `total run on the ${REFERENCE_SIDE}² sheet`).toBeLessThanOrEqual(
        BUDGET.totalMs,
      );
      expect(
        longestTask.worstMs,
        `longest blocking task, in ${longestTask.where} — each pass allocates ${((REFERENCE_SIDE * REFERENCE_SIDE * 4) / 1024 / 1024).toFixed(0)} MB working buffers inside a ${DEFAULT_SLICE_MS} ms time slice, so an allocation plus the slice that follows it is one task`,
      ).toBeLessThanOrEqual(BUDGET.taskMs);
      expect(widestProgressGapMs, 'widest gap between progress ticks').toBeLessThanOrEqual(
        BUDGET.progressMs,
      );
    },
    120_000,
  );

  it(
    'reports a monotonic ratio that reaches 1, so the progress bar cannot go backwards',
    async () => {
      const ratios: number[] = [];
      const cleaned = await removeBackground(sheet, REMOVAL_OPTIONS, {
        onProgress: (ratio) => ratios.push(ratio),
      });
      await sliceSprites(cleaned, SLICE_OPTIONS, {
        onProgress: (ratio) => ratios.push(ratio + 1),
      });

      for (let index = 1; index < ratios.length; index++) {
        expect(ratios[index]).toBeGreaterThanOrEqual(ratios[index - 1] ?? 0);
      }
      expect(ratios[ratios.length - 1]).toBe(2);
    },
    120_000,
  );

  it(
    'takes effect within 200 ms of a cancel asked for mid-run',
    async () => {
      const signal = { cancelled: false };
      let askedAt = 0;
      // Far enough in that the flood fill is under way on any machine that can
      // run this test at all, and far short of the ~1 s the full pass takes.
      const ask = setTimeout(() => {
        askedAt = nowMs();
        signal.cancelled = true;
      }, 120);

      const started = nowMs();
      let error: unknown;
      try {
        await removeBackground(sheet, REMOVAL_OPTIONS, { signal });
      } catch (caught) {
        error = caught;
      }
      const settledAt = nowMs();
      clearTimeout(ask);

      // If this fires, the run finished before the cancel was even asked for
      // and the latency below would be measured against nothing.
      expect(askedAt).toBeGreaterThan(0);
      expect(isCancelled(error)).toBe(true);
      expect((error as Error).name).toBe('AbortError');

      const latencyMs = settledAt - askedAt;
      report('cancel latency', latencyMs, BUDGET.cancelMs);
      expect(latencyMs).toBeLessThanOrEqual(BUDGET.cancelMs);

      // And it really did stop early rather than run to completion.
      expect(settledAt - started).toBeLessThan(120 + BUDGET.cancelMs);
    },
    120_000,
  );

  it(
    'stops slicing on a cancel too, not just background removal',
    async () => {
      const cleaned = await removeBackground(sheet, REMOVAL_OPTIONS);

      const signal = { cancelled: false };
      let askedAt = 0;
      const ask = setTimeout(() => {
        askedAt = nowMs();
        signal.cancelled = true;
      }, 60);

      let error: unknown;
      try {
        await sliceSprites(cleaned, SLICE_OPTIONS, { signal });
      } catch (caught) {
        error = caught;
      }
      const settledAt = nowMs();
      clearTimeout(ask);

      expect(askedAt).toBeGreaterThan(0);
      expect(isCancelled(error)).toBe(true);
      expect(settledAt - askedAt).toBeLessThanOrEqual(BUDGET.cancelMs);
    },
    120_000,
  );
});
