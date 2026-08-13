/**
 * The UI's only write path into the model.
 *
 * Two kinds of write live here, and the split matters:
 *   - `store.dispatch(command)` for anything a user should be able to undo;
 *   - `store.replace(next)` for view bookkeeping — focus and job progress —
 *     which `src/state/store.ts` documents as history-free on purpose.
 *
 * Geometry commands need pixels, and only the UI owns a canvas, so every
 * region gesture goes through the `build*Command` helpers with a
 * `CropFulfiller` that re-crops from whatever the workspace is showing.
 */
import { store, type JobState } from '../state/store';
import {
  addAlternative,
  applyNamePrefix,
  buildAddRegionCommand,
  buildMergeCommand,
  buildMoveCommand,
  buildResizeCommand,
  buildSplitCommand,
  deleteSprite,
  renameSprite,
  selectAll,
  selectNone,
  setActiveAlternative,
  setOption,
  toggleSelected,
  type CropFulfiller,
  type CropImage,
} from '../state/commands';
import type { CropRequest, ResizeHandle, SplitAxis } from '../core/model/regionOps';
import { squareCropPixels, type RgbColor } from '../core/imageOps';
import { readPixels, writePixels } from '../core/export/zip';
import type { ProcessingOptions, Rect, SpriteAlternative } from '../core/contracts';

// ── Sprites ───────────────────────────────────────────────────────────────

export function dispatchRename(spriteId: string, name: string): void {
  store.dispatch(renameSprite(spriteId, name));
}

export function dispatchToggleSelected(spriteId: string): void {
  store.dispatch(toggleSelected(spriteId));
}

export function dispatchSelectAll(): void {
  store.dispatch(selectAll());
}

export function dispatchSelectNone(): void {
  store.dispatch(selectNone());
}

export function dispatchDelete(spriteId: string): void {
  store.dispatch(deleteSprite(spriteId));
}

/**
 * Renames the selection, not the sheet. Every other bulk control in the
 * toolbar is scoped to the selection, so this one has to be too — otherwise
 * "Apply" silently renames sprites the user has just deselected.
 */
export function dispatchNamePrefix(prefix: string): void {
  store.dispatch(applyNamePrefix(prefix, { selectedOnly: true }));
}

// ── Alternatives ──────────────────────────────────────────────────────────

export function dispatchSetActiveAlternative(spriteId: string, alternativeId: string): void {
  store.dispatch(setActiveAlternative(spriteId, alternativeId));
}

export function dispatchAddAlternative(spriteId: string, alternative: SpriteAlternative): void {
  store.dispatch(addAlternative(spriteId, alternative));
}

// ── Options ───────────────────────────────────────────────────────────────

export function dispatchOption<K extends keyof ProcessingOptions>(
  key: K,
  value: ProcessingOptions[K],
): void {
  store.dispatch(setOption(key, value));
}

// ── View state (deliberately not undoable) ────────────────────────────────

export function setFocusedSprite(spriteId: string | null): void {
  const state = store.getState();
  if (state.focusedSpriteId === spriteId) return;
  store.replace({ ...state, focusedSpriteId: spriteId });
}

export function setJob(job: JobState): void {
  store.replace({ ...store.getState(), job });
}

// ── Region gestures ───────────────────────────────────────────────────────

/**
 * What a re-crop is taken from. Both sheets are needed because the pipeline
 * crops differently per mode (`pipeline.worker.ts:208-219`).
 */
export interface CropContext {
  /** Post-removal sheet from the last analyze run (`AnalyzeResult.preview`). */
  cleaned: CanvasImageSource | null;
  /** Sampled background colour from the same run. */
  background: RgbColor;
}

/** Draw a window of a sheet into a fresh buffer; out-of-image pixels stay clear. */
function windowOf(
  source: CanvasImageSource,
  x: number,
  y: number,
  width: number,
  height: number,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, x, y, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  }
  return canvas;
}

/**
 * Re-crop a region exactly the way the worker cropped the detected ones.
 *
 * Tight mode takes the cleaned sheet, which is what `cropPixels(cleaned, …)`
 * does on the worker. Square-crop mode must composite the *raw* colours through
 * the cleaned alpha instead — cropping the cleaned sheet there would delete the
 * background the mode exists to preserve, so a hand-edited sprite and a
 * detected one would carry different pixel semantics into one export. The
 * compositing itself is `core/imageOps.squareCropPixels`, not a reimplementation.
 */
export function cropFulfiller(context: CropContext): CropFulfiller {
  return (request: CropRequest): CropImage => {
    const state = store.getState();
    const raw = state.source?.bitmap ?? null;
    const cleaned = context.cleaned ?? raw;
    const rect = request.rect;

    if (state.options.squareCropMode && raw && cleaned) {
      const side = Math.max(1, Math.max(Math.round(rect.width), Math.round(rect.height)));
      const originX = Math.round(rect.x + rect.width / 2 - side / 2);
      const originY = Math.round(rect.y + rect.height / 2 - side / 2);
      const rawWindow = readPixels(windowOf(raw, originX, originY, side, side));
      const maskWindow = readPixels(windowOf(cleaned, originX, originY, side, side));
      // Translated so the square the helper derives lands on the window origin.
      const local = {
        x: Math.round(rect.x) - originX,
        y: Math.round(rect.y) - originY,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      const composited = writePixels(
        squareCropPixels(rawWindow, maskWindow, local, context.background),
      );
      return { bitmap: composited, width: composited.width, height: composited.height };
    }

    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const canvas = cleaned
      ? windowOf(cleaned, rect.x, rect.y, width, height)
      : document.createElement('canvas');
    return { bitmap: canvas, width, height };
  };
}

export function dispatchAddRegion(rect: Rect, crops: CropContext): void {
  const command = buildAddRegionCommand(store.getState(), rect, cropFulfiller(crops));
  if (command) store.dispatch(command);
}

export function dispatchMoveRegion(
  spriteId: string,
  dx: number,
  dy: number,
  crops: CropContext,
): void {
  const command = buildMoveCommand(store.getState(), spriteId, dx, dy, cropFulfiller(crops));
  if (command) store.dispatch(command);
}

export function dispatchResizeRegion(
  spriteId: string,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  crops: CropContext,
): void {
  const command = buildResizeCommand(
    store.getState(),
    spriteId,
    handle,
    dx,
    dy,
    cropFulfiller(crops),
  );
  if (command) store.dispatch(command);
}

export function dispatchSplitRegion(
  spriteId: string,
  axis: SplitAxis,
  at: number,
  crops: CropContext,
): void {
  const command = buildSplitCommand(store.getState(), spriteId, axis, at, cropFulfiller(crops));
  if (command) store.dispatch(command);
}

export function dispatchMergeRegions(
  spriteIds: readonly string[],
  crops: CropContext,
): void {
  const command = buildMergeCommand(store.getState(), spriteIds, cropFulfiller(crops));
  if (command) store.dispatch(command);
}
