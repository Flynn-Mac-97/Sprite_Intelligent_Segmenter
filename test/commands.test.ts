/**
 * TARGET.md outcome 2, pass line: "undo/redo restores identical pixels".
 *
 * Every command here is applied through the real store and then inverted; the
 * assertion is not just structural equality but *bitmap object identity*, so a
 * command that quietly re-created a crop would fail even if the numbers matched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  Command,
  ProcessingOptions,
  Rect,
  SpriteAlternative,
  SpriteData,
} from '../src/core/contracts';
import {
  RESIZE_HANDLES,
  clampRect,
  hitTest,
  mergeRects,
  nextRegionId,
  planAddRegion,
  planMerge,
  planMove,
  planResize,
  planSplit,
  resizeByHandle,
  splitRect,
  type CropRequest,
  type ResizeHandle,
} from '../src/core/model/regionOps';
import {
  addAlternative,
  addRegion,
  applyNamePrefix,
  buildAddRegionCommand,
  buildMergeCommand,
  buildMoveCommand,
  buildResizeCommand,
  buildSplitCommand,
  deleteSprite,
  mergeRegions,
  moveRegion,
  renameSprite,
  resizeRegion,
  selectAll,
  selectNone,
  setActiveAlternative,
  setOption,
  splitRegion,
  toggleSelected,
  type CropImage,
} from '../src/state/commands';
import {
  COALESCE_WINDOW_MS,
  createStore,
  type AppState,
  type SourceImage,
} from '../src/state/store';

// ── Fixtures ──────────────────────────────────────────────────────────────

const BOUNDS: Rect = { x: 0, y: 0, width: 256, height: 256 };

/**
 * Node has no `ImageBitmap`, but `Blob` is a member of `ImageBitmapSource` and
 * exists at runtime, so every fixture bitmap is a distinct object we can track
 * by reference. The tag registry lets a structural diff notice swapped pixels.
 */
const bitmapTags = new Map<ImageBitmapSource, string>();
let bitmapCounter = 0;

function makeBitmap(tag: string): ImageBitmapSource {
  bitmapCounter += 1;
  const bitmap = new Blob([`${tag}#${bitmapCounter}`]);
  bitmapTags.set(bitmap, `${tag}#${bitmapCounter}`);
  return bitmap;
}

function tagOf(bitmap: ImageBitmapSource): string {
  return bitmapTags.get(bitmap) ?? 'untracked';
}

function makeCrop(tag: string, width: number, height: number): CropImage {
  return { bitmap: makeBitmap(tag), width, height };
}

function cropFor(request: CropRequest): CropImage {
  return makeCrop(request.regionId, request.rect.width, request.rect.height);
}

function makeSprite(
  id: string,
  rect: Rect,
  options: { selected?: boolean; generated?: boolean } = {},
): SpriteData {
  const baselineId = `${id}#baseline`;
  const alternatives: SpriteAlternative[] = [
    {
      id: baselineId,
      label: 'Original',
      kind: 'original',
      bitmap: makeBitmap(`${id}-baseline`),
      width: rect.width,
      height: rect.height,
      createdAt: 1,
    },
  ];
  if (options.generated) {
    alternatives.push({
      id: `${id}#gen`,
      label: 'Generated 1',
      kind: 'generated',
      bitmap: makeBitmap(`${id}-generated`),
      width: rect.width,
      height: rect.height,
      createdAt: 2,
      provenance: {
        model: 'test-model',
        prompt: 'pixel art',
        sourceHash: 'abc123',
        createdAt: 2,
        generationId: 'gen-1',
      },
    });
  }
  return {
    id,
    name: id,
    region: { ...rect, id: `${id}-region`, pixelCount: rect.width * rect.height, origin: 'detected' },
    baselineId,
    alternatives,
    activeAlternativeId: baselineId,
    selected: options.selected ?? true,
  };
}

function baseState(): AppState {
  return {
    source: null,
    sprites: [
      makeSprite('s1', { x: 0, y: 0, width: 32, height: 32 }),
      makeSprite('s2', { x: 40, y: 0, width: 48, height: 24 }, { generated: true }),
      makeSprite('s3', { x: 0, y: 40, width: 16, height: 64 }, { selected: false }),
    ],
    options: {
      backgroundTolerance: 30,
      minSpriteSize: 64,
      padding: 2,
      mergeGap: 4,
      exportScale: 'auto',
      edgeTrim: 1,
      innerStroke: 0,
      removeEnclosedBackground: true,
      squareCropMode: false,
    },
    focusedSpriteId: 's2',
    job: { status: 'idle', ratio: 0 },
  };
}

function requireSprite(state: AppState, spriteId: string): SpriteData {
  const sprite = state.sprites.find((candidate) => candidate.id === spriteId);
  if (!sprite) throw new Error(`fixture is missing sprite ${spriteId}`);
  return sprite;
}

// ── Equality that cares about pixels ──────────────────────────────────────

/** Sprite order, alternative order, and which bitmap each alternative holds. */
function pixelFingerprint(state: AppState): string[] {
  return state.sprites.flatMap((sprite) =>
    sprite.alternatives.map(
      (alternative) =>
        `${sprite.id}|${sprite.region.x},${sprite.region.y},${sprite.region.width},${sprite.region.height}` +
        `|${alternative.id}|${tagOf(alternative.bitmap)}|${alternative.width}x${alternative.height}` +
        `|active=${sprite.activeAlternativeId}`,
    ),
  );
}

/**
 * `restoreObjects` asserts that the very objects that were displaced came back,
 * which is what undo must do. Redo legitimately rebuilds the wrapper objects —
 * but never the pixels, so bitmap identity is checked in both directions.
 */
function expectIdenticalState(
  actual: AppState,
  expected: AppState,
  options: { restoreObjects?: boolean } = {},
): void {
  const restoreObjects = options.restoreObjects ?? true;
  expect(actual.sprites.map((sprite) => sprite.id)).toEqual(
    expected.sprites.map((sprite) => sprite.id),
  );
  expect(pixelFingerprint(actual)).toEqual(pixelFingerprint(expected));
  expect(actual).toEqual(expected);
  expect(actual.options).toEqual(expected.options);
  expect(actual.focusedSpriteId).toBe(expected.focusedSpriteId);
  expect(actual.source).toBe(expected.source);

  // The pass line: the same bitmap objects, not equivalent ones.
  actual.sprites.forEach((sprite, index) => {
    const other = expected.sprites[index];
    expect(other).toBeDefined();
    if (!other) return;
    expect(sprite.alternatives.length).toBe(other.alternatives.length);
    sprite.alternatives.forEach((alternative, altIndex) => {
      const otherAlternative = other.alternatives[altIndex];
      expect(otherAlternative).toBeDefined();
      if (!otherAlternative) return;
      expect(alternative.bitmap).toBe(otherAlternative.bitmap);
      if (restoreObjects) expect(alternative).toBe(otherAlternative);
    });
  });
}

// ── Command scenarios ─────────────────────────────────────────────────────

interface Scenario {
  name: string;
  build(state: AppState): Command<AppState>;
}

const scenarios: Scenario[] = [
  {
    name: 'renameSprite',
    build: () => renameSprite('s1', 'hero_idle'),
  },
  {
    name: 'toggleSelected',
    build: () => toggleSelected('s3'),
  },
  {
    name: 'selectAll',
    build: () => selectAll(),
  },
  {
    name: 'selectNone',
    build: () => selectNone(),
  },
  {
    name: 'deleteSprite (focused)',
    build: () => deleteSprite('s2'),
  },
  {
    name: 'deleteSprite (middle of list)',
    build: () => deleteSprite('s1'),
  },
  {
    name: 'addRegion',
    build: () => {
      const id = nextRegionId();
      const plan = planAddRegion({ x: 100, y: 100, width: 20, height: 20 }, BOUNDS, id);
      return addRegion({ id, name: 'drawn', region: plan.region, crop: cropFor(plan.request) });
    },
  },
  {
    name: 'resizeRegion',
    build: (state) => {
      const sprite = requireSprite(state, 's1');
      const plan = planResize(sprite.region, 'se', 12, 9, BOUNDS, 8);
      return resizeRegion(sprite.id, plan.region, cropFor(plan.request));
    },
  },
  {
    name: 'resizeRegion (sprite with a generated alternative)',
    build: (state) => {
      const sprite = requireSprite(state, 's2');
      const plan = planResize(sprite.region, 'nw', -6, -4, BOUNDS, 8);
      return resizeRegion(sprite.id, plan.region, cropFor(plan.request));
    },
  },
  {
    name: 'moveRegion',
    build: (state) => {
      const sprite = requireSprite(state, 's3');
      const plan = planMove(sprite.region, 17, -3, BOUNDS);
      return moveRegion(sprite.id, { x: plan.region.x, y: plan.region.y }, cropFor(plan.request));
    },
  },
  {
    name: 'splitRegion (vertical)',
    build: (state) => {
      const sprite = requireSprite(state, 's2');
      const ids: [string, string] = [nextRegionId(), nextRegionId()];
      const plan = planSplit(sprite.region, 'vertical', sprite.region.x + 20, ids);
      return splitRegion(sprite.id, 'vertical', plan.at, [
        { id: ids[0], name: 'left', region: plan.parts[0], crop: cropFor(plan.requests[0]) },
        { id: ids[1], name: 'right', region: plan.parts[1], crop: cropFor(plan.requests[1]) },
      ]);
    },
  },
  {
    name: 'splitRegion (horizontal)',
    build: (state) => {
      const sprite = requireSprite(state, 's3');
      const ids: [string, string] = [nextRegionId(), nextRegionId()];
      const plan = planSplit(sprite.region, 'horizontal', sprite.region.y + 30, ids);
      return splitRegion(sprite.id, 'horizontal', plan.at, [
        { id: ids[0], name: 'top', region: plan.parts[0], crop: cropFor(plan.requests[0]) },
        { id: ids[1], name: 'bottom', region: plan.parts[1], crop: cropFor(plan.requests[1]) },
      ]);
    },
  },
  {
    name: 'mergeRegions',
    build: (state) => {
      const first = requireSprite(state, 's1');
      const second = requireSprite(state, 's3');
      const id = nextRegionId();
      const plan = planMerge([first.region, second.region], id);
      return mergeRegions([first.id, second.id], {
        id,
        name: 'merged',
        region: plan.region,
        crop: cropFor(plan.request),
      });
    },
  },
  {
    name: 'setActiveAlternative',
    build: () => setActiveAlternative('s2', 's2#gen'),
  },
  {
    name: 'addAlternative',
    build: () =>
      addAlternative('s1', {
        id: 's1#imported',
        label: 'Imported 1',
        kind: 'imported',
        bitmap: makeBitmap('s1-imported'),
        width: 32,
        height: 32,
        createdAt: 3,
      }),
  },
  {
    name: 'setOption (number)',
    build: () => setOption('backgroundTolerance', 77),
  },
  {
    name: 'setOption (boolean)',
    build: () => setOption('squareCropMode', true),
  },
  {
    name: 'setOption (union)',
    build: () => setOption('exportScale', 2),
  },
  {
    name: 'applyNamePrefix',
    build: () => applyNamePrefix('hero'),
  },
  {
    name: 'applyNamePrefix (selected only)',
    build: () => applyNamePrefix('sel', { selectedOnly: true }),
  },
];

describe('commands round-trip', () => {
  for (const scenario of scenarios) {
    it(`${scenario.name}: apply then invert restores the exact prior state`, () => {
      const initial = baseState();
      const store = createStore(initial);
      const command = scenario.build(store.getState());

      store.dispatch(command);
      expect(store.getState()).not.toBe(initial);
      expect(store.getHistory().canUndo).toBe(true);
      expect(store.getHistory().undoLabel).toBe(command.label);

      const applied = store.getState();
      store.undo();
      expectIdenticalState(store.getState(), initial);

      // …and redo lands back on the same state, pixels included.
      store.redo();
      expectIdenticalState(store.getState(), applied, { restoreObjects: false });
    });
  }
});

describe('command semantics', () => {
  it('renameSprite changes only the target name', () => {
    const store = createStore(baseState());
    store.dispatch(renameSprite('s2', 'boss'));
    expect(store.getState().sprites.map((sprite) => sprite.name)).toEqual(['s1', 'boss', 's3']);
  });

  it('applyNamePrefix follows the legacy <prefix>_001 scheme in list order', () => {
    const store = createStore(baseState());
    store.dispatch(applyNamePrefix('hero'));
    expect(store.getState().sprites.map((sprite) => sprite.name)).toEqual([
      'hero_001',
      'hero_002',
      'hero_003',
    ]);
  });

  it('applyNamePrefix with selectedOnly leaves unselected names alone', () => {
    const store = createStore(baseState());
    store.dispatch(applyNamePrefix('sel', { selectedOnly: true }));
    expect(store.getState().sprites.map((sprite) => sprite.name)).toEqual([
      'sel_001',
      'sel_002',
      's3',
    ]);
  });

  it('deleteSprite restores list order on undo', () => {
    const store = createStore(baseState());
    store.dispatch(deleteSprite('s1'));
    expect(store.getState().sprites.map((sprite) => sprite.id)).toEqual(['s2', 's3']);
    store.undo();
    expect(store.getState().sprites.map((sprite) => sprite.id)).toEqual(['s1', 's2', 's3']);
  });

  it('deleteSprite clears focus when the focused sprite goes, and restores it', () => {
    const store = createStore(baseState());
    store.dispatch(deleteSprite('s2'));
    expect(store.getState().focusedSpriteId).toBeNull();
    store.undo();
    expect(store.getState().focusedSpriteId).toBe('s2');
  });

  it('splitRegion replaces the original in place', () => {
    const initial = baseState();
    const store = createStore(initial);
    const sprite = requireSprite(initial, 's2');
    const ids: [string, string] = ['part-a', 'part-b'];
    const plan = planSplit(sprite.region, 'vertical', sprite.region.x + 20, ids);
    store.dispatch(
      splitRegion(sprite.id, 'vertical', plan.at, [
        { id: ids[0], name: 'left', region: plan.parts[0], crop: cropFor(plan.requests[0]) },
        { id: ids[1], name: 'right', region: plan.parts[1], crop: cropFor(plan.requests[1]) },
      ]),
    );
    expect(store.getState().sprites.map((s) => s.id)).toEqual(['s1', 'part-a', 'part-b', 's3']);
    expect(store.getState().focusedSpriteId).toBe('part-a');
  });

  it('mergeRegions lands at the earliest index and unwinds to the original order', () => {
    const initial = baseState();
    const store = createStore(initial);
    const first = requireSprite(initial, 's1');
    const third = requireSprite(initial, 's3');
    const plan = planMerge([first.region, third.region], 'merged-1');
    store.dispatch(
      mergeRegions(['s1', 's3'], {
        id: 'merged-1',
        name: 'merged',
        region: plan.region,
        crop: cropFor(plan.request),
      }),
    );
    expect(store.getState().sprites.map((sprite) => sprite.id)).toEqual(['merged-1', 's2']);
    store.undo();
    expect(store.getState().sprites.map((sprite) => sprite.id)).toEqual(['s1', 's2', 's3']);
  });

  it('split then merge round-trips the geometry', () => {
    const initial = baseState();
    const store = createStore(initial);
    const original = requireSprite(initial, 's2').region;
    const ids: [string, string] = ['half-a', 'half-b'];

    const split = planSplit(original, 'vertical', original.x + 13, ids);
    store.dispatch(
      splitRegion('s2', 'vertical', split.at, [
        { id: ids[0], name: 'a', region: split.parts[0], crop: cropFor(split.requests[0]) },
        { id: ids[1], name: 'b', region: split.parts[1], crop: cropFor(split.requests[1]) },
      ]),
    );

    const partA = requireSprite(store.getState(), 'half-a').region;
    const partB = requireSprite(store.getState(), 'half-b').region;
    const merge = planMerge([partA, partB], 'rejoined');
    store.dispatch(
      mergeRegions(ids, {
        id: 'rejoined',
        name: 'rejoined',
        region: merge.region,
        crop: cropFor(merge.request),
      }),
    );

    const result = requireSprite(store.getState(), 'rejoined').region;
    expect({
      x: result.x,
      y: result.y,
      width: result.width,
      height: result.height,
    }).toEqual({
      x: original.x,
      y: original.y,
      width: original.width,
      height: original.height,
    });
    expect(result.origin).toBe('merged');
  });

  it('geometry edits swap the baseline crop and leave generated alternatives untouched', () => {
    const initial = baseState();
    const store = createStore(initial);
    const before = requireSprite(initial, 's2');
    const generatedBefore = before.alternatives[1];
    const baselineBefore = before.alternatives[0];
    expect(generatedBefore).toBeDefined();
    expect(baselineBefore).toBeDefined();

    const plan = planResize(before.region, 'se', 10, 10, BOUNDS, 8);
    store.dispatch(resizeRegion('s2', plan.region, cropFor(plan.request)));

    const after = requireSprite(store.getState(), 's2');
    expect(after.alternatives[1]).toBe(generatedBefore); // never overwritten
    expect(after.alternatives[0]?.id).toBe(before.baselineId); // same id…
    expect(after.alternatives[0]?.bitmap).not.toBe(baselineBefore?.bitmap); // …new pixels
    expect(after.region.width).toBe(plan.region.width);

    store.undo();
    const restored = requireSprite(store.getState(), 's2');
    expect(restored.alternatives[0]?.bitmap).toBe(baselineBefore?.bitmap);
  });

  it('addAlternative appends and activates without touching existing alternatives', () => {
    const initial = baseState();
    const store = createStore(initial);
    const before = requireSprite(initial, 's2').alternatives.slice();
    const alternative: SpriteAlternative = {
      id: 's2#gen2',
      label: 'Generated 2',
      kind: 'generated',
      bitmap: makeBitmap('s2-generated-2'),
      width: 48,
      height: 24,
      createdAt: 9,
    };
    store.dispatch(addAlternative('s2', alternative));
    const after = requireSprite(store.getState(), 's2');
    expect(after.alternatives.slice(0, 2)).toEqual(before);
    expect(after.alternatives[0]).toBe(before[0]);
    expect(after.alternatives[1]).toBe(before[1]);
    expect(after.alternatives[2]).toBe(alternative);
    expect(after.activeAlternativeId).toBe('s2#gen2');
  });

  it('addAlternative can be non-activating', () => {
    const store = createStore(baseState());
    store.dispatch(
      addAlternative(
        's2',
        {
          id: 's2#import',
          label: 'Imported',
          kind: 'imported',
          bitmap: makeBitmap('s2-import'),
          width: 48,
          height: 24,
          createdAt: 9,
        },
        { activate: false },
      ),
    );
    expect(requireSprite(store.getState(), 's2').activeAlternativeId).toBe('s2#baseline');
  });

  it('setActiveAlternative refuses an unknown alternative', () => {
    const store = createStore(baseState());
    store.dispatch(setActiveAlternative('s2', 'nope'));
    expect(store.getHistory().canUndo).toBe(false);
    expect(requireSprite(store.getState(), 's2').activeAlternativeId).toBe('s2#baseline');
  });

  it('mergeRegions refuses fewer than two live sprites', () => {
    const store = createStore(baseState());
    const plan = planMerge([requireSprite(store.getState(), 's1').region], 'merged-x');
    store.dispatch(
      mergeRegions(['s1', 'ghost'], {
        id: 'merged-x',
        name: 'merged',
        region: plan.region,
        crop: cropFor(plan.request),
      }),
    );
    expect(store.getHistory().canUndo).toBe(false);
    expect(store.getState().sprites.map((sprite) => sprite.id)).toEqual(['s1', 's2', 's3']);
  });

  it('setOption carries a readable label and restores the prior value', () => {
    const store = createStore(baseState());
    const command = setOption('edgeTrim', 3);
    expect(command.label).toBe('Set edge trim to 3');
    store.dispatch(command);
    expect(store.getState().options.edgeTrim).toBe(3);
    store.undo();
    expect(store.getState().options.edgeTrim).toBe(1);
    expect(setOption('squareCropMode', true).label).toBe('Set square crop mode to on');
  });

  it('commands targeting a missing sprite are inert', () => {
    const initial = baseState();
    const store = createStore(initial);
    store.dispatch(renameSprite('ghost', 'x'));
    store.dispatch(toggleSelected('ghost'));
    store.dispatch(deleteSprite('ghost'));
    expect(store.getState()).toBe(initial);
    expect(store.getHistory().canUndo).toBe(false);
  });
});

// ── Store and history ─────────────────────────────────────────────────────

describe('store history', () => {
  it('reports labels for the next undo and redo', () => {
    const store = createStore(baseState());
    expect(store.getHistory()).toEqual({ canUndo: false, canRedo: false });
    store.dispatch(renameSprite('s1', 'a'));
    expect(store.getHistory().undoLabel).toBe('Rename sprite to "a"');
    store.undo();
    expect(store.getHistory()).toMatchObject({
      canUndo: false,
      canRedo: true,
      redoLabel: 'Rename sprite to "a"',
    });
  });

  it('keeps getHistory reference-stable between changes', () => {
    const store = createStore(baseState());
    const first = store.getHistory();
    expect(store.getHistory()).toBe(first);
    store.dispatch(renameSprite('s1', 'a'));
    expect(store.getHistory()).not.toBe(first);
  });

  it('drops the redo stack once a new command is dispatched', () => {
    const store = createStore(baseState());
    store.dispatch(renameSprite('s1', 'a'));
    store.undo();
    expect(store.getHistory().canRedo).toBe(true);
    store.dispatch(renameSprite('s2', 'b'));
    expect(store.getHistory().canRedo).toBe(false);
  });

  it('replace does not create an undo step', () => {
    const store = createStore(baseState());
    const next: AppState = { ...store.getState(), job: { status: 'running', ratio: 0.5 } };
    store.replace(next);
    expect(store.getState()).toBe(next);
    expect(store.getHistory().canUndo).toBe(false);
  });

  it('clearHistory empties both stacks but keeps the state', () => {
    const store = createStore(baseState());
    store.dispatch(renameSprite('s1', 'a'));
    const state = store.getState();
    store.clearHistory();
    expect(store.getState()).toBe(state);
    expect(store.getHistory()).toEqual({ canUndo: false, canRedo: false });
  });

  it('notifies subscribers until they unsubscribe', () => {
    const store = createStore(baseState());
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });
    store.dispatch(renameSprite('s1', 'a'));
    store.undo();
    unsubscribe();
    store.redo();
    expect(calls).toBe(2);
  });
});

// ── Gesture coalescing ────────────────────────────────────────────────────

describe('gesture coalescing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function undoDepth(store: ReturnType<typeof createStore>): number {
    let depth = 0;
    while (store.getHistory().canUndo) {
      store.undo();
      depth += 1;
    }
    return depth;
  }

  it('a 90-tick slider drag is one undo entry back to the starting value', () => {
    const initial = stateWithSource();
    const store = createStore(initial);
    expect(store.getState().options.backgroundTolerance).toBe(30);

    for (let value = 31; value <= 120; value += 1) {
      store.dispatch(setOption('backgroundTolerance', value));
      vi.advanceTimersByTime(4); // ~250 Hz drag, well inside the window
    }
    expect(store.getState().options.backgroundTolerance).toBe(120);
    expect(store.getHistory().undoLabel).toBe('Set background tolerance to 120');

    store.undo();
    expect(store.getState().options.backgroundTolerance).toBe(30);
    expect(store.getHistory().canUndo).toBe(false);
    expectIdenticalState(store.getState(), initial);

    // …and one redo returns to the end of the drag, not to tick two.
    store.redo();
    expect(store.getState().options.backgroundTolerance).toBe(120);
    expect(store.getHistory().canRedo).toBe(false);
  });

  it('a drag no longer evicts region edits from the stack', () => {
    const store = createStore(stateWithSource());
    const resize = buildResizeCommand(store.getState(), 's1', 'se', 20, 20, cropFor);
    expect(resize).not.toBeNull();
    if (!resize) return;
    store.dispatch(resize);
    vi.advanceTimersByTime(COALESCE_WINDOW_MS + 1);
    const editedWidth = requireSprite(store.getState(), 's1').region.width;

    // Three full slider sweeps: 270 dispatches, past HISTORY_LIMIT on its own.
    for (let sweep = 0; sweep < 3; sweep += 1) {
      for (let value = 1; value <= 90; value += 1) {
        store.dispatch(setOption('backgroundTolerance', value));
        vi.advanceTimersByTime(4);
      }
      vi.advanceTimersByTime(COALESCE_WINDOW_MS + 1);
    }

    expect(undoDepth(store)).toBe(4); // 1 resize + 3 sweeps, not 271
    expect(requireSprite(store.getState(), 's1').region.width).not.toBe(editedWidth);
  });

  it('dispatches separated by more than the window stay separate', () => {
    const store = createStore(stateWithSource());
    store.dispatch(setOption('padding', 4));
    vi.advanceTimersByTime(COALESCE_WINDOW_MS + 1);
    store.dispatch(setOption('padding', 6));
    expect(undoDepth(store)).toBe(2);
    expect(store.getState().options.padding).toBe(2);
  });

  it('a different command kind breaks the run', () => {
    const store = createStore(stateWithSource());
    store.dispatch(setOption('padding', 4));
    store.dispatch(setOption('padding', 5));
    store.dispatch(renameSprite('s1', 'interloper'));
    store.dispatch(setOption('padding', 6));
    store.dispatch(setOption('padding', 7));
    expect(undoDepth(store)).toBe(3); // padding run, rename, padding run
  });

  it('a different target of the same kind breaks the run', () => {
    const store = createStore(stateWithSource());
    store.dispatch(setOption('padding', 4));
    store.dispatch(setOption('edgeTrim', 3));
    store.dispatch(setOption('padding', 5));
    expect(undoDepth(store)).toBe(3);
    expect(store.getState().options).toMatchObject({ padding: 2, edgeTrim: 1 });
  });

  it('coalesces per sprite, and inverts to the pre-gesture pixels', () => {
    const initial = stateWithSource();
    const store = createStore(initial);

    // A held arrow key: eight nudges on one sprite, then eight on another.
    for (let i = 0; i < 8; i += 1) {
      const first = buildMoveCommand(store.getState(), 's1', 1, 0, cropFor);
      if (first) store.dispatch(first);
      vi.advanceTimersByTime(30);
    }
    for (let i = 0; i < 8; i += 1) {
      const second = buildMoveCommand(store.getState(), 's3', 0, 1, cropFor);
      if (second) store.dispatch(second);
      vi.advanceTimersByTime(30);
    }
    expect(requireSprite(store.getState(), 's1').region.x).toBe(8);
    expect(requireSprite(store.getState(), 's3').region.y).toBe(48);

    expect(undoDepth(store)).toBe(2);
    expectIdenticalState(store.getState(), initial);
  });

  it('typing a name coalesces into one entry per sprite', () => {
    const initial = stateWithSource();
    const store = createStore(initial);
    for (const name of ['h', 'he', 'her', 'hero']) {
      store.dispatch(renameSprite('s2', name));
      vi.advanceTimersByTime(60);
    }
    expect(requireSprite(store.getState(), 's2').name).toBe('hero');
    expect(store.getHistory().undoLabel).toBe('Rename sprite to "hero"');
    expect(undoDepth(store)).toBe(1);
    expectIdenticalState(store.getState(), initial);
  });

  it('discrete commands never coalesce, however fast they arrive', () => {
    const store = createStore(stateWithSource());
    store.dispatch(toggleSelected('s1'));
    store.dispatch(toggleSelected('s1'));
    store.dispatch(toggleSelected('s1'));
    expect(undoDepth(store)).toBe(3);
  });

  it('a run does not reopen across an undo', () => {
    const store = createStore(stateWithSource());
    store.dispatch(setOption('padding', 4));
    store.dispatch(setOption('padding', 5));
    store.undo();
    store.dispatch(setOption('padding', 6));
    expect(undoDepth(store)).toBe(1);
    expect(store.getState().options.padding).toBe(2);
  });
});

// ── Randomised unwind ─────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCommand(state: AppState, rng: () => number): Command<AppState> | null {
  const sprites = state.sprites;
  const sprite = sprites[Math.floor(rng() * sprites.length)];
  const other = sprites[Math.floor(rng() * sprites.length)];
  const pick = Math.floor(rng() * 14);

  switch (pick) {
    case 0:
      return sprite ? renameSprite(sprite.id, `name-${Math.floor(rng() * 1000)}`) : null;
    case 1:
      return sprite ? toggleSelected(sprite.id) : null;
    case 2:
      return selectAll();
    case 3:
      return selectNone();
    case 4:
      return sprites.length > 2 && sprite ? deleteSprite(sprite.id) : null;
    case 5: {
      const id = nextRegionId();
      const plan = planAddRegion(
        {
          x: Math.floor(rng() * 200),
          y: Math.floor(rng() * 200),
          width: 4 + Math.floor(rng() * 40),
          height: 4 + Math.floor(rng() * 40),
        },
        BOUNDS,
        id,
      );
      return addRegion({ id, name: id, region: plan.region, crop: cropFor(plan.request) });
    }
    case 6: {
      if (!sprite) return null;
      const handle: ResizeHandle = RESIZE_HANDLES[Math.floor(rng() * RESIZE_HANDLES.length)] ?? 'se';
      const plan = planResize(
        sprite.region,
        handle,
        Math.round((rng() - 0.5) * 40),
        Math.round((rng() - 0.5) * 40),
        BOUNDS,
        8,
      );
      return resizeRegion(sprite.id, plan.region, cropFor(plan.request));
    }
    case 7: {
      if (!sprite) return null;
      const plan = planMove(
        sprite.region,
        Math.round((rng() - 0.5) * 60),
        Math.round((rng() - 0.5) * 60),
        BOUNDS,
      );
      return moveRegion(sprite.id, { x: plan.region.x, y: plan.region.y }, cropFor(plan.request));
    }
    case 8: {
      if (!sprite || sprite.region.width < 4) return null;
      const ids: [string, string] = [nextRegionId(), nextRegionId()];
      const plan = planSplit(
        sprite.region,
        rng() < 0.5 ? 'vertical' : 'horizontal',
        (rng() < 0.5 ? sprite.region.x : sprite.region.y) + 1 + Math.floor(rng() * 8),
        ids,
      );
      return splitRegion(sprite.id, plan.axis, plan.at, [
        { id: ids[0], name: ids[0], region: plan.parts[0], crop: cropFor(plan.requests[0]) },
        { id: ids[1], name: ids[1], region: plan.parts[1], crop: cropFor(plan.requests[1]) },
      ]);
    }
    case 9: {
      if (!sprite || !other || sprite.id === other.id) return null;
      const id = nextRegionId();
      const plan = planMerge([sprite.region, other.region], id);
      return mergeRegions([sprite.id, other.id], {
        id,
        name: id,
        region: plan.region,
        crop: cropFor(plan.request),
      });
    }
    case 10: {
      if (!sprite) return null;
      const alternative =
        sprite.alternatives[Math.floor(rng() * sprite.alternatives.length)];
      return alternative ? setActiveAlternative(sprite.id, alternative.id) : null;
    }
    case 11: {
      if (!sprite) return null;
      const id = `${sprite.id}#alt-${nextRegionId()}`;
      return addAlternative(sprite.id, {
        id,
        label: 'Generated',
        kind: 'generated',
        bitmap: makeBitmap(id),
        width: sprite.region.width,
        height: sprite.region.height,
        createdAt: 5,
      });
    }
    case 12: {
      const options: Array<() => Command<AppState>> = [
        () => setOption('backgroundTolerance', Math.floor(rng() * 120)),
        () => setOption('minSpriteSize', Math.floor(rng() * 256)),
        () => setOption('padding', Math.floor(rng() * 8)),
        () => setOption('exportScale', rng() < 0.5 ? 'auto' : 1 + Math.floor(rng() * 4)),
        () => setOption('squareCropMode', rng() < 0.5),
        () => setOption('removeEnclosedBackground', rng() < 0.5),
      ];
      const build = options[Math.floor(rng() * options.length)];
      return build ? build() : null;
    }
    default:
      return applyNamePrefix(`batch${Math.floor(rng() * 9)}`);
  }
}

describe('randomised undo/redo', () => {
  it('unwinds a 50-command sequence back to the exact starting state', () => {
    const initial = baseState();
    const store = createStore(initial);
    const rng = mulberry32(0x5eed);

    let effective = 0;
    for (let i = 0; i < 50; i += 1) {
      const command = randomCommand(store.getState(), rng);
      if (!command) continue;
      const before = store.getState();
      store.dispatch(command);
      if (store.getState() !== before) effective += 1;
    }
    expect(effective).toBeGreaterThan(30);

    const finalState = store.getState();
    expect(finalState).not.toBe(initial);

    let undone = 0;
    while (store.getHistory().canUndo) {
      store.undo();
      undone += 1;
    }
    // Adjacent same-target edits coalesce, so entries ≤ dispatches — but every
    // dispatch is still covered: the stack unwinds to the exact starting state.
    expect(undone).toBeGreaterThan(0);
    expect(undone).toBeLessThanOrEqual(effective);
    expectIdenticalState(store.getState(), initial);

    // Redo the whole sequence: same structure, same bitmap objects.
    while (store.getHistory().canRedo) store.redo();
    expectIdenticalState(store.getState(), finalState, { restoreObjects: false });
  });

  it('interleaved undo/redo lands on the same state each time', () => {
    const store = createStore(baseState());
    const rng = mulberry32(99);
    for (let i = 0; i < 12; i += 1) {
      const command = randomCommand(store.getState(), rng);
      if (command) store.dispatch(command);
    }
    const target = store.getState();
    for (let i = 0; i < 5; i += 1) {
      store.undo();
      store.redo();
      expectIdenticalState(store.getState(), target, { restoreObjects: false });
    }
  });
});

// ── Geometry ──────────────────────────────────────────────────────────────

describe('regionOps geometry', () => {
  it('clampRect never escapes the bounds', () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 500; i += 1) {
      const bounds: Rect = {
        x: Math.floor(rng() * 50) - 25,
        y: Math.floor(rng() * 50) - 25,
        width: 1 + Math.floor(rng() * 300),
        height: 1 + Math.floor(rng() * 300),
      };
      const rect: Rect = {
        x: Math.floor(rng() * 800) - 400,
        y: Math.floor(rng() * 800) - 400,
        width: Math.floor(rng() * 800) - 200,
        height: Math.floor(rng() * 800) - 200,
      };
      const clamped = clampRect(rect, bounds);
      expect(clamped.x).toBeGreaterThanOrEqual(bounds.x);
      expect(clamped.y).toBeGreaterThanOrEqual(bounds.y);
      expect(clamped.width).toBeGreaterThan(0);
      expect(clamped.height).toBeGreaterThan(0);
      expect(clamped.x + clamped.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(clamped.y + clamped.height).toBeLessThanOrEqual(bounds.y + bounds.height);
      expect(Number.isInteger(clamped.x)).toBe(true);
      expect(Number.isInteger(clamped.width)).toBe(true);
    }
  });

  it('clampRect keeps a rect that already fits', () => {
    const rect: Rect = { x: 10, y: 12, width: 30, height: 40 };
    expect(clampRect(rect, BOUNDS)).toEqual(rect);
  });

  it('splitRect tiles the original and mergeRects rebuilds it', () => {
    const rng = mulberry32(11);
    for (let i = 0; i < 300; i += 1) {
      const rect: Rect = {
        x: Math.floor(rng() * 100),
        y: Math.floor(rng() * 100),
        width: 2 + Math.floor(rng() * 120),
        height: 2 + Math.floor(rng() * 120),
      };
      const axis = rng() < 0.5 ? 'vertical' : 'horizontal';
      const at = Math.floor(rng() * 200) - 50;
      const [first, second] = splitRect(rect, axis, at);
      expect(first.width).toBeGreaterThan(0);
      expect(first.height).toBeGreaterThan(0);
      expect(second.width).toBeGreaterThan(0);
      expect(second.height).toBeGreaterThan(0);
      expect(mergeRects([first, second])).toEqual(rect);
    }
  });

  it('splitRect cuts where asked', () => {
    const rect: Rect = { x: 10, y: 10, width: 40, height: 20 };
    expect(splitRect(rect, 'vertical', 25)).toEqual([
      { x: 10, y: 10, width: 15, height: 20 },
      { x: 25, y: 10, width: 25, height: 20 },
    ]);
    expect(splitRect(rect, 'horizontal', 18)).toEqual([
      { x: 10, y: 10, width: 40, height: 8 },
      { x: 10, y: 18, width: 40, height: 12 },
    ]);
  });

  it('mergeRects covers every input and handles the empty list', () => {
    expect(mergeRects([])).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(
      mergeRects([
        { x: 10, y: 10, width: 10, height: 10 },
        { x: 40, y: 5, width: 10, height: 30 },
      ]),
    ).toEqual({ x: 10, y: 5, width: 40, height: 30 });
  });

  it('resizeByHandle respects the minimum size and the bounds for all 8 handles', () => {
    const rng = mulberry32(23);
    const minSize = 12;
    for (const handle of RESIZE_HANDLES) {
      for (let i = 0; i < 120; i += 1) {
        const rect: Rect = {
          x: Math.floor(rng() * 200),
          y: Math.floor(rng() * 200),
          width: 12 + Math.floor(rng() * 40),
          height: 12 + Math.floor(rng() * 40),
        };
        const resized = resizeByHandle(
          rect,
          handle,
          Math.round((rng() - 0.5) * 600),
          Math.round((rng() - 0.5) * 600),
          BOUNDS,
          minSize,
        );
        expect(resized.width).toBeGreaterThanOrEqual(minSize);
        expect(resized.height).toBeGreaterThanOrEqual(minSize);
        expect(resized.x).toBeGreaterThanOrEqual(BOUNDS.x);
        expect(resized.y).toBeGreaterThanOrEqual(BOUNDS.y);
        expect(resized.x + resized.width).toBeLessThanOrEqual(BOUNDS.x + BOUNDS.width);
        expect(resized.y + resized.height).toBeLessThanOrEqual(BOUNDS.y + BOUNDS.height);
      }
    }
  });

  it('resizeByHandle moves only the dragged edges', () => {
    const rect: Rect = { x: 50, y: 50, width: 40, height: 40 };
    expect(resizeByHandle(rect, 'e', 10, 10, BOUNDS, 4)).toEqual({
      x: 50,
      y: 50,
      width: 50,
      height: 40,
    });
    expect(resizeByHandle(rect, 'nw', -10, -20, BOUNDS, 4)).toEqual({
      x: 40,
      y: 30,
      width: 50,
      height: 60,
    });
    expect(resizeByHandle(rect, 's', -100, 5, BOUNDS, 4)).toEqual({
      x: 50,
      y: 50,
      width: 40,
      height: 45,
    });
  });

  it('resizeByHandle cannot invert a rect', () => {
    const rect: Rect = { x: 50, y: 50, width: 40, height: 40 };
    const collapsed = resizeByHandle(rect, 'nw', 500, 500, BOUNDS, 6);
    expect(collapsed.width).toBe(6);
    expect(collapsed.height).toBe(6);
    expect(collapsed.x + collapsed.width).toBe(90);
    expect(collapsed.y + collapsed.height).toBe(90);
  });

  it('hitTest returns the topmost region under a point', () => {
    const regions = [
      { id: 'a', x: 0, y: 0, width: 50, height: 50, pixelCount: 0, origin: 'detected' as const },
      { id: 'b', x: 20, y: 20, width: 50, height: 50, pixelCount: 0, origin: 'manual' as const },
    ];
    expect(hitTest(regions, { x: 30, y: 30 })?.id).toBe('b');
    expect(hitTest(regions, { x: 5, y: 5 })?.id).toBe('a');
    expect(hitTest(regions, { x: 50, y: 5 })).toBeNull();
    expect(hitTest(regions, { x: 0, y: 0 })?.id).toBe('a');
  });

  it('nextRegionId is unique', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 500; i += 1) ids.add(nextRegionId());
    expect(ids.size).toBe(500);
  });

  it('planMove keeps the size and stays inside the bounds', () => {
    const region = requireSprite(baseState(), 's2').region;
    const plan = planMove(region, 500, 500, BOUNDS);
    expect(plan.region.width).toBe(region.width);
    expect(plan.region.height).toBe(region.height);
    expect(plan.region.x + plan.region.width).toBe(BOUNDS.width);
    expect(plan.request.rect).toEqual({
      x: plan.region.x,
      y: plan.region.y,
      width: plan.region.width,
      height: plan.region.height,
    });
  });

  it('plans mark provenance on the regions they create', () => {
    const region = requireSprite(baseState(), 's1').region;
    expect(planAddRegion({ x: 0, y: 0, width: 8, height: 8 }, BOUNDS).region.origin).toBe('manual');
    expect(planSplit(region, 'vertical', 10, ['a', 'b']).parts[0].origin).toBe('split');
    expect(planMerge([region], 'm').region.origin).toBe('merged');
    expect(planResize(region, 'se', 4, 4, BOUNDS).region.origin).toBe('detected');
  });
});

// ── Gesture builders ──────────────────────────────────────────────────────

/** Node has no `ImageBitmap`; no command reads the source pixels. */
function sourceStub(): SourceImage {
  const bitmap = { width: BOUNDS.width, height: BOUNDS.height } as unknown as ImageBitmap;
  return { name: 'sheet.png', width: BOUNDS.width, height: BOUNDS.height, hash: 'sha', bitmap };
}

function stateWithSource(): AppState {
  return { ...baseState(), source: sourceStub() };
}

describe('gesture builders', () => {
  it('resize builds a command whose crop matches the new geometry, and unwinds', () => {
    const initial = stateWithSource();
    const store = createStore(initial);
    const requests: CropRequest[] = [];
    const command = buildResizeCommand(store.getState(), 's1', 'se', 20, 20, (request) => {
      requests.push(request);
      return cropFor(request);
    });
    expect(command).not.toBeNull();
    if (!command) return;

    store.dispatch(command);
    const region = requireSprite(store.getState(), 's1').region;
    const request = requests[0];
    expect(requests).toHaveLength(1);
    expect(request?.rect).toEqual({
      x: region.x,
      y: region.y,
      width: region.width,
      height: region.height,
    });
    const baseline = requireSprite(store.getState(), 's1').alternatives[0];
    expect(baseline?.width).toBe(region.width);

    store.undo();
    expectIdenticalState(store.getState(), initial);
  });

  it('move refuses a no-op drag and unwinds a real one', () => {
    const initial = stateWithSource();
    const store = createStore(initial);
    expect(buildMoveCommand(store.getState(), 's1', 0, 0, cropFor)).toBeNull();
    const command = buildMoveCommand(store.getState(), 's1', 5, 7, cropFor);
    expect(command).not.toBeNull();
    if (!command) return;
    store.dispatch(command);
    expect(requireSprite(store.getState(), 's1').region).toMatchObject({ x: 5, y: 7 });
    store.undo();
    expectIdenticalState(store.getState(), initial);
  });

  it('split then merge through the builders round-trips the geometry', () => {
    const initial = stateWithSource();
    const store = createStore(initial);
    const original = requireSprite(initial, 's2').region;

    const split = buildSplitCommand(store.getState(), 's2', 'vertical', original.x + 11, cropFor);
    expect(split).not.toBeNull();
    if (!split) return;
    store.dispatch(split);
    const parts = store.getState().sprites.filter((sprite) => sprite.region.origin === 'split');
    expect(parts).toHaveLength(2);
    expect(parts.map((sprite) => sprite.name)).toEqual(['s2_a', 's2_b']);

    const merge = buildMergeCommand(
      store.getState(),
      parts.map((sprite) => sprite.id),
      cropFor,
    );
    expect(merge).not.toBeNull();
    if (!merge) return;
    store.dispatch(merge);

    const merged = store.getState().sprites.find((sprite) => sprite.region.origin === 'merged');
    expect(merged?.region).toMatchObject({
      x: original.x,
      y: original.y,
      width: original.width,
      height: original.height,
    });

    store.undo();
    store.undo();
    expectIdenticalState(store.getState(), initial);
  });

  it('builders refuse to run without a source image or a live sprite', () => {
    const noSource = createStore(baseState());
    expect(buildAddRegionCommand(noSource.getState(), BOUNDS, cropFor)).toBeNull();
    expect(buildResizeCommand(noSource.getState(), 's1', 'n', 1, 1, cropFor)).toBeNull();
    const withSource = createStore(stateWithSource());
    expect(buildResizeCommand(withSource.getState(), 'ghost', 'n', 1, 1, cropFor)).toBeNull();
    expect(buildMergeCommand(withSource.getState(), ['s1', 'ghost'], cropFor)).toBeNull();
    expect(buildSplitCommand(withSource.getState(), 'ghost', 'vertical', 4, cropFor)).toBeNull();
  });

  it('addRegion via the builder clamps to the source and focuses the new sprite', () => {
    const store = createStore(stateWithSource());
    const command = buildAddRegionCommand(
      store.getState(),
      { x: 250, y: 250, width: 40, height: 40 },
      cropFor,
      'drawn',
    );
    expect(command).not.toBeNull();
    if (!command) return;
    store.dispatch(command);
    const added = requireSprite(store.getState(), store.getState().focusedSpriteId ?? '');
    expect(added.name).toBe('drawn');
    expect(added.region.x + added.region.width).toBeLessThanOrEqual(BOUNDS.width);
    expect(added.region.origin).toBe('manual');
  });
});

// ── Option coverage guard ─────────────────────────────────────────────────

describe('setOption covers every processing option', () => {
  it('produces a labelled command for each key', () => {
    const state = baseState();
    const keys = Object.keys(state.options) as Array<keyof ProcessingOptions>;
    expect(keys.length).toBe(9);
    for (const key of keys) {
      const command = setOption(key, state.options[key]);
      expect(command.kind).toBe('setOption');
      expect(command.label.startsWith('Set ')).toBe(true);
      expect(command.label).not.toContain('undefined');
    }
  });
});
