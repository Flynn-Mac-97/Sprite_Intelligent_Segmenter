/**
 * History integrity across a re-run and a discard.
 *
 * TARGET.md outcome 2: "all state changes undo/redo" — but an undo stack that
 * outlives the sprites it was recorded against is worse than no undo at all.
 * `store.clearHistory()` exists precisely for that, and the commands that make
 * it necessary are the array-wide ones: `selectAll`, `selectNone` and
 * `applyNamePrefix` capture `state.sprites` whole and put the *entire* array
 * back on invert, while `deleteSprite` re-inserts a sprite that no longer has
 * a sheet to belong to.
 *
 * So these tests drive the real caller — import, edit, re-run / New image, undo
 * — rather than the store in isolation. The last test in the file pins the
 * failure mode itself against a bare store, so the value of the ones above it
 * is legible even when they are green.
 *
 * The pipeline worker is the only thing mocked: it needs a real browser, and
 * what is under test here is the *state* transition a finished run performs.
 */
import { act, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AnalyzeResult, SpriteData, SpriteRegion } from '../../src/core/contracts';
import { deleteSprite, selectNone } from '../../src/state/commands';
import { createInitialState, createStore, store } from '../../src/state/store';
import {
  cardFor,
  clickButton,
  flush,
  focusCard,
  press,
  renderApp,
  resetStore,
} from '../support/harness';

// ── The worker stands in, the app does not ────────────────────────────────

const pipeline = vi.hoisted(() => ({
  /** Results handed to the next `analyze()` calls, in order. */
  queue: [] as AnalyzeResult[],
  cancels: 0,
}));

vi.mock('../../src/core/pipelineClient', () => ({
  analyze: (
    _bitmap: unknown,
    _options: unknown,
    onProgress: (progress: { stage: string; ratio: number }) => void,
  ) => {
    const next = pipeline.queue.shift();
    onProgress({ stage: 'slicing', ratio: 0.5 });
    return {
      result: next
        ? Promise.resolve(next)
        : Promise.reject(new Error('no analyze result was queued for this run')),
      cancel: () => {
        pipeline.cancels += 1;
      },
    };
  },
  disposePipelineWorker: () => {},
}));

function analyzeResult(prefix: string, count: number): AnalyzeResult {
  const regions: SpriteRegion[] = Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-region-${index}`,
    x: index * 40,
    y: 0,
    width: 32,
    height: 32,
    pixelCount: 900,
    origin: 'detected',
  }));
  return {
    type: 'result',
    jobId: `job-${prefix}`,
    regions,
    crops: regions.map(
      () => ({ width: 32, height: 32, close: () => {} }) as unknown as ImageBitmap,
    ),
    preview: { width: 256, height: 256, close: () => {} } as unknown as ImageBitmap,
    background: { r: 20, g: 22, b: 28 },
    elapsedMs: 42,
  };
}

/** Drops a file on the import surface and waits for the run to land. */
async function importSheet(name: string, result: AnalyzeResult): Promise<void> {
  pipeline.queue.push(result);
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('the drop zone has no file input');
  const file = new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });

  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
  await waitFor(() => {
    expect(store.getState().source?.name).toBe(name);
  });
  // The grid and the region overlay defer their first populated render by a
  // tick, so nothing is focusable until that lands.
  await flush();
}

/** Re-runs detection on the sheet already loaded, with a fresh detection. */
async function rerun(result: AnalyzeResult): Promise<void> {
  pipeline.queue.push(result);
  clickButton('Re-run detection');
  await waitFor(() => {
    expect(store.getState().sprites[0]?.id).toBe(result.regions[0]?.id);
  });
}

function spriteIds(): string[] {
  return store.getState().sprites.map((sprite) => sprite.id);
}

/** Ctrl+Z and friends are bound on `window`, so any bubbling target will do. */
function shortcut(key: string, init: KeyboardEventInit = {}, target: Element = document.body): void {
  fireEvent.keyDown(target, { key, ctrlKey: true, ...init });
}

const SHEET_A = () => analyzeResult('a', 3);
const SHEET_B = () => analyzeResult('b', 2);

describe('history integrity', () => {
  beforeEach(() => {
    resetStore();
    pipeline.queue.length = 0;
    pipeline.cancels = 0;
  });

  it('records an edit against the sheet it was made on', async () => {
    await renderApp();
    await importSheet('sheet_a.png', SHEET_A());

    expect(spriteIds()).toEqual(['a-region-0', 'a-region-1', 'a-region-2']);
    // A detection result is not a user edit: it must not sit on the stack.
    expect(store.getHistory().canUndo).toBe(false);

    clickButton('Select none');

    expect(store.getHistory().canUndo).toBe(true);
    expect(store.getHistory().undoLabel).toBe('Deselect all sprites');
    expect(store.getState().sprites.every((sprite) => !sprite.selected)).toBe(true);
  });

  it('drops the undo stack when a re-run replaces the sprites', async () => {
    await renderApp();
    await importSheet('sheet_a.png', SHEET_A());
    clickButton('Select none');
    expect(store.getHistory().canUndo).toBe(true);

    await rerun(SHEET_B());

    // Every command on the stack was recorded against sprites that no longer
    // exist; keeping it would let undo write them back over the new detection.
    expect(store.getHistory().canUndo).toBe(false);
    expect(store.getHistory().canRedo).toBe(false);
  });

  it('undo after a re-run leaves the new detection untouched', async () => {
    await renderApp();
    await importSheet('sheet_a.png', SHEET_A());
    clickButton('Select none');

    await rerun(SHEET_B());
    const detected = store.getState().sprites;
    expect(detected.map((sprite) => sprite.id)).toEqual(['b-region-0', 'b-region-1']);

    shortcut('z');
    clickButton('Undo');

    // Not "the ids happen to match": the array itself must be the one the run
    // produced, so a whole-array invert shows up as a failure here.
    expect(store.getState().sprites).toBe(detected);
    expect(spriteIds()).toEqual(['b-region-0', 'b-region-1']);
    expect(store.getState().source?.name).toBe('sheet_a.png');
  });

  it('undo after "New image" does not repopulate the discarded sheet', async () => {
    await renderApp();
    await importSheet('sheet_a.png', SHEET_A());

    // An edit that, inverted, would put a sprite back: delete one from the grid.
    focusCard('a-region-1');
    press('Delete');
    expect(spriteIds()).toEqual(['a-region-0', 'a-region-2']);

    clickButton('New image');
    await waitFor(() => {
      expect(store.getState().source).toBeNull();
    });
    expect(store.getState().sprites).toEqual([]);

    shortcut('z');
    clickButton('Undo');

    // A sprite standing in an app with no source image has no crop to show, no
    // region to sit in and nothing to export against.
    expect(store.getState().sprites).toEqual([]);
    expect(store.getState().source).toBeNull();
    expect(store.getHistory().canUndo).toBe(false);
  });

  it('Ctrl+Z undoes and Ctrl+Shift+Z / Ctrl+Y redo', async () => {
    await renderApp();
    await importSheet('sheet_a.png', SHEET_A());

    focusCard('a-region-0');
    press(' ');
    expect(store.getState().sprites[0]?.selected).toBe(false);

    shortcut('z');
    expect(store.getState().sprites[0]?.selected).toBe(true);

    shortcut('z', { shiftKey: true });
    expect(store.getState().sprites[0]?.selected).toBe(false);

    shortcut('z');
    shortcut('y');
    expect(store.getState().sprites[0]?.selected).toBe(false);
  });

  it('leaves Ctrl+Z alone inside a text field, which owns its own undo', async () => {
    await renderApp();
    await importSheet('sheet_a.png', SHEET_A());

    clickButton('Select none');
    expect(store.getState().sprites.every((sprite) => !sprite.selected)).toBe(true);

    const prefix = document.querySelector<HTMLInputElement>('#name-prefix');
    if (!prefix) throw new Error('the name-prefix field is not mounted');
    act(() => {
      prefix.focus();
    });
    shortcut('z', {}, prefix);

    // The app's own history must not move when the caret is in a field.
    expect(store.getState().sprites.every((sprite) => !sprite.selected)).toBe(true);
    expect(store.getHistory().canUndo).toBe(true);
  });

  it('keeps the undo label visible on the header button', async () => {
    await renderApp();
    await importSheet('sheet_a.png', SHEET_A());
    focusCard('a-region-2');
    press(' ');

    const undo = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      (button.textContent ?? '').includes('Undo'),
    );
    expect(undo?.textContent).toContain('Toggle sprite selection');
    expect(undo?.getAttribute('aria-disabled')).toBeNull();
    expect(cardFor('a-region-2').dataset['selected']).toBeUndefined();
  });

  /**
   * The failure mode the four tests above exist to prevent, pinned against a
   * bare store so it stays legible: without a `clearHistory()` call between the
   * edit and the replacement, one undo writes the whole previous sheet back
   * over the new detection. This is the shape of the bug — the tests above are
   * what prove the app does not have it.
   */
  it('shows what an uncleared stack does: whole-array invert over a new sheet', () => {
    const bare = createStore(createInitialState());
    const first = [detachedSprite('a-0'), detachedSprite('a-1')];
    bare.replace({ ...createInitialState(), sprites: first });

    bare.dispatch(selectNone());
    expect(bare.getState().sprites.every((sprite) => !sprite.selected)).toBe(true);

    // A re-run: new sprites, no `clearHistory()`.
    const second = [detachedSprite('b-0')];
    bare.replace({ ...bare.getState(), sprites: second });

    bare.undo();

    expect(bare.getState().sprites.map((sprite) => sprite.id)).toEqual(['a-0', 'a-1']);
    expect(bare.getState().sprites).not.toBe(second);

    // And the same for a discard: the deleted sprite walks back into an empty
    // sheet, which is what the "New image" test above forbids.
    const other = createStore(createInitialState());
    other.replace({ ...createInitialState(), sprites: [detachedSprite('c-0')] });
    other.dispatch(deleteSprite('c-0'));
    other.replace({ ...createInitialState(), source: null, sprites: [] });
    other.undo();
    expect(other.getState().sprites).toHaveLength(1);
    expect(other.getState().source).toBeNull();
  });
});

/** Minimal sprite for the bare-store demonstration above. */
function detachedSprite(id: string): SpriteData {
  return {
    id,
    name: id,
    region: { id, x: 0, y: 0, width: 8, height: 8, pixelCount: 64, origin: 'detected' as const },
    baselineId: `${id}#baseline`,
    alternatives: [
      {
        id: `${id}#baseline`,
        label: 'Original',
        kind: 'original' as const,
        bitmap: {} as ImageBitmapSource,
        width: 8,
        height: 8,
        createdAt: 0,
      },
    ],
    activeAlternativeId: `${id}#baseline`,
    selected: true,
  };
}
