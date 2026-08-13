/**
 * Every undoable change to `AppState`, as a `Command<AppState>` factory
 * (TARGET.md outcome 2: "all state changes undo/redo").
 *
 * ## How reversal works
 *
 * `apply` never mutates the state it is given: it returns a new tree and stores
 * a closure on the command instance that puts the previous values back. The
 * closure captures the *objects* it displaced — sprites, alternatives, bitmaps
 * — so `invert` restores identical pixels without recomputing anything. Redo
 * simply calls `apply` again, which re-captures against the same prior state.
 *
 * ## Pixels
 *
 * A command never crops, scales or draws. Geometry edits that invalidate a crop
 * take the replacement pixels as a `CropImage` argument: the UI asks
 * `regionOps.plan*` for the geometry plus a `CropRequest`, renders that request
 * from the source bitmap, then constructs the command. The command carries both
 * the new bitmap and (after `apply`) the old one.
 *
 * ## Alternatives
 *
 * Generated and imported alternatives are never overwritten or reordered
 * (`AGENTS.md:113`). A geometry edit rewrites only the baseline alternative —
 * the one whose id is `SpriteData.baselineId` — and does so by substituting a
 * new object with the same id, leaving the previous object intact for undo.
 */

import type {
  Command,
  ProcessingOptions,
  Rect,
  SpriteAlternative,
  SpriteData,
  SpriteRegion,
} from '../core/contracts';
import {
  nextRegionId,
  planAddRegion,
  planMerge,
  planMove,
  planResize,
  planSplit,
  type CropRequest,
  type ResizeHandle,
  type SplitAxis,
} from '../core/model/regionOps';
import type { AppState, CoalescableCommand } from './store';

// ── Payloads ──────────────────────────────────────────────────────────────

/** Pixels the UI produced for a `regionOps.CropRequest`. */
export interface CropImage {
  bitmap: ImageBitmapSource;
  width: number;
  height: number;
  /** Refreshed opaque-pixel count for the region; left alone when omitted. */
  pixelCount?: number;
}

/** Everything needed to build a sprite without reading state. */
export interface NewSpriteInput {
  id: string;
  name: string;
  region: SpriteRegion;
  crop: CropImage;
  /** Baseline alternative id. Defaults to `<id>#baseline`. */
  alternativeId?: string;
  alternativeLabel?: string;
  createdAt?: number;
  /** Included in the next export. Defaults to true. */
  selected?: boolean;
}

// ── Command plumbing ──────────────────────────────────────────────────────

interface Applied {
  next: AppState;
  undo(state: AppState): AppState;
}

type Plan = (state: AppState) => Applied | null;

/**
 * Wrap a plan as a command. The plan runs on `apply` and hands back both the
 * new state and the closure that reverses it; returning `null` makes the
 * command a no-op, which `store.dispatch` refuses to push onto the stack.
 *
 * `coalesceKey` names the thing being edited (an option key, a sprite id). The
 * store merges adjacent commands that share one — see `COALESCE_WINDOW_MS`. Only
 * commands that a continuous input can emit in a stream declare a key; discrete
 * actions such as delete or merge leave it undefined and always stand alone.
 */
function makeCommand(
  kind: string,
  label: string,
  plan: Plan,
  coalesceKey?: string,
): CoalescableCommand<AppState> {
  let undo: ((state: AppState) => AppState) | null = null;
  return {
    kind,
    label,
    coalesceKey,
    apply(state) {
      const applied = plan(state);
      if (!applied) {
        undo = null;
        return state;
      }
      undo = applied.undo;
      return applied.next;
    },
    invert(state) {
      return undo ? undo(state) : state;
    },
  };
}

// ── Immutable helpers ─────────────────────────────────────────────────────

function replaceAt<T>(list: readonly T[], index: number, value: T): T[] {
  const next = list.slice();
  next[index] = value;
  return next;
}

function insertAt<T>(list: readonly T[], index: number, value: T): T[] {
  const next = list.slice();
  next.splice(Math.min(Math.max(index, 0), next.length), 0, value);
  return next;
}

function withSprites(state: AppState, sprites: SpriteData[]): AppState {
  return { ...state, sprites };
}

/** Restore one sprite by id, putting the captured object back byte for byte. */
function restoreSprite(state: AppState, spriteId: string, sprite: SpriteData): AppState {
  return withSprites(
    state,
    state.sprites.map((candidate) => (candidate.id === spriteId ? sprite : candidate)),
  );
}

/** Shared shape for the single-sprite commands. */
function updateSprite(
  state: AppState,
  spriteId: string,
  edit: (sprite: SpriteData) => SpriteData | null,
): Applied | null {
  const index = state.sprites.findIndex((sprite) => sprite.id === spriteId);
  const previous = state.sprites[index];
  if (index < 0 || !previous) return null;
  const updated = edit(previous);
  if (!updated || updated === previous) return null;
  return {
    next: withSprites(state, replaceAt(state.sprites, index, updated)),
    undo: (current) => restoreSprite(current, spriteId, previous),
  };
}

export function createSprite(input: NewSpriteInput): SpriteData {
  const alternativeId = input.alternativeId ?? `${input.id}#baseline`;
  const baseline: SpriteAlternative = {
    id: alternativeId,
    label: input.alternativeLabel ?? 'Original',
    kind: 'original',
    bitmap: input.crop.bitmap,
    width: input.crop.width,
    height: input.crop.height,
    createdAt: input.createdAt ?? Date.now(),
  };
  return {
    id: input.id,
    name: input.name,
    region:
      input.crop.pixelCount === undefined
        ? input.region
        : { ...input.region, pixelCount: input.crop.pixelCount },
    baselineId: alternativeId,
    alternatives: [baseline],
    activeAlternativeId: alternativeId,
    selected: input.selected ?? true,
  };
}

/**
 * Swap a sprite's geometry and its baseline pixels together. Non-baseline
 * alternatives keep their object identity and their order.
 */
function withGeometry(sprite: SpriteData, region: SpriteRegion, crop: CropImage): SpriteData {
  const index = sprite.alternatives.findIndex(
    (alternative) => alternative.id === sprite.baselineId,
  );
  const previous = index < 0 ? undefined : sprite.alternatives[index];
  const baseline: SpriteAlternative = previous
    ? { ...previous, bitmap: crop.bitmap, width: crop.width, height: crop.height }
    : {
        id: sprite.baselineId,
        label: 'Original',
        kind: 'original',
        bitmap: crop.bitmap,
        width: crop.width,
        height: crop.height,
        createdAt: 0,
      };
  const alternatives =
    previous && index >= 0
      ? replaceAt(sprite.alternatives, index, baseline)
      : [baseline, ...sprite.alternatives];
  return {
    ...sprite,
    region: crop.pixelCount === undefined ? region : { ...region, pixelCount: crop.pixelCount },
    alternatives,
  };
}

// ── Naming ────────────────────────────────────────────────────────────────

/** Typing in a name field emits one of these per keystroke, so it coalesces. */
export function renameSprite(spriteId: string, name: string): Command<AppState> {
  return makeCommand(
    'renameSprite',
    `Rename sprite to "${name}"`,
    (state) =>
      updateSprite(state, spriteId, (sprite) =>
        sprite.name === name ? null : { ...sprite, name },
      ),
    `renameSprite:${spriteId}`,
  );
}

export interface NamePrefixOptions {
  /** Rename only the selected sprites. Default false — renames everything. */
  selectedOnly?: boolean;
  /** Zero-padding width, matching the legacy `sprite_001` scheme. Default 3. */
  padding?: number;
  /** First index. Default 1. */
  start?: number;
}

/** Batch rename to `<prefix>_001`, `<prefix>_002`, … in sprite order. */
export function applyNamePrefix(
  prefix: string,
  options: NamePrefixOptions = {},
): Command<AppState> {
  const selectedOnly = options.selectedOnly ?? false;
  const padding = Math.max(1, Math.round(options.padding ?? 3));
  const start = Math.round(options.start ?? 1);
  return makeCommand('applyNamePrefix', `Apply name prefix "${prefix}"`, (state) => {
    const previous = state.sprites;
    let counter = start;
    let changed = false;
    const sprites = previous.map((sprite) => {
      if (selectedOnly && !sprite.selected) return sprite;
      const name = `${prefix}_${String(counter).padStart(padding, '0')}`;
      counter += 1;
      if (name === sprite.name) return sprite;
      changed = true;
      return { ...sprite, name };
    });
    if (!changed) return null;
    return {
      next: withSprites(state, sprites),
      undo: (current) => withSprites(current, previous.slice()),
    };
  });
}

// ── Selection ─────────────────────────────────────────────────────────────

export function toggleSelected(spriteId: string): Command<AppState> {
  return makeCommand('toggleSelected', 'Toggle sprite selection', (state) =>
    updateSprite(state, spriteId, (sprite) => ({ ...sprite, selected: !sprite.selected })),
  );
}

function setSelection(kind: string, label: string, selected: boolean): Command<AppState> {
  return makeCommand(kind, label, (state) => {
    const previous = state.sprites;
    if (previous.every((sprite) => sprite.selected === selected)) return null;
    const sprites = previous.map((sprite) =>
      sprite.selected === selected ? sprite : { ...sprite, selected },
    );
    return {
      next: withSprites(state, sprites),
      undo: (current) => withSprites(current, previous.slice()),
    };
  });
}

export function selectAll(): Command<AppState> {
  return setSelection('selectAll', 'Select all sprites', true);
}

export function selectNone(): Command<AppState> {
  return setSelection('selectNone', 'Deselect all sprites', false);
}

// ── Region editing ────────────────────────────────────────────────────────

export function deleteSprite(spriteId: string): Command<AppState> {
  return makeCommand('deleteSprite', 'Delete sprite', (state) => {
    const index = state.sprites.findIndex((sprite) => sprite.id === spriteId);
    const previous = state.sprites[index];
    if (index < 0 || !previous) return null;
    const previousFocus = state.focusedSpriteId;
    const sprites = state.sprites.slice();
    sprites.splice(index, 1);
    return {
      next: {
        ...state,
        sprites,
        focusedSpriteId: previousFocus === spriteId ? null : previousFocus,
      },
      undo: (current) => ({
        ...current,
        sprites: insertAt(
          current.sprites.filter((sprite) => sprite.id !== spriteId),
          index,
          previous,
        ),
        focusedSpriteId: previousFocus,
      }),
    };
  });
}

/** Add a hand-drawn region. Build `input` from `regionOps.planAddRegion`. */
export function addRegion(input: NewSpriteInput): Command<AppState> {
  const sprite = createSprite(input);
  return makeCommand('addRegion', 'Add region', (state) => {
    if (state.sprites.some((candidate) => candidate.id === sprite.id)) return null;
    const previousFocus = state.focusedSpriteId;
    return {
      next: { ...state, sprites: [...state.sprites, sprite], focusedSpriteId: sprite.id },
      undo: (current) => ({
        ...current,
        sprites: current.sprites.filter((candidate) => candidate.id !== sprite.id),
        focusedSpriteId: previousFocus,
      }),
    };
  });
}

/**
 * Move an edge or corner. `region` and `crop` come from
 * `regionOps.planResize` plus the UI's fulfilment of its `CropRequest`.
 */
export function resizeRegion(
  spriteId: string,
  region: SpriteRegion,
  crop: CropImage,
): Command<AppState> {
  return makeCommand(
    'resizeRegion',
    'Resize region',
    (state) => updateSprite(state, spriteId, (sprite) => withGeometry(sprite, region, crop)),
    // Held arrow keys nudge in a stream; one held key is one undo step.
    `resizeRegion:${spriteId}`,
  );
}

/** Translate a region. Size is preserved; the pixels underneath are not. */
export function moveRegion(
  spriteId: string,
  position: { x: number; y: number },
  crop: CropImage,
): Command<AppState> {
  return makeCommand(
    'moveRegion',
    'Move region',
    (state) =>
      updateSprite(state, spriteId, (sprite) => {
        if (sprite.region.x === position.x && sprite.region.y === position.y) return null;
        return withGeometry(sprite, { ...sprite.region, x: position.x, y: position.y }, crop);
      }),
    `moveRegion:${spriteId}`,
  );
}

/**
 * Replace one sprite with the two halves of a cut, in place. `parts` comes from
 * `regionOps.planSplit`; each half carries the pixels the UI cropped for it.
 */
export function splitRegion(
  spriteId: string,
  axis: SplitAxis,
  at: number,
  parts: readonly [NewSpriteInput, NewSpriteInput],
): Command<AppState> {
  const created = [createSprite(parts[0]), createSprite(parts[1])];
  const createdIds = new Set(created.map((sprite) => sprite.id));
  const direction = axis === 'vertical' ? 'vertically' : 'horizontally';
  return makeCommand('splitRegion', `Split region ${direction} at ${Math.round(at)}`, (state) => {
    const index = state.sprites.findIndex((sprite) => sprite.id === spriteId);
    const previous = state.sprites[index];
    if (index < 0 || !previous) return null;
    if (state.sprites.some((sprite) => createdIds.has(sprite.id))) return null;
    const previousFocus = state.focusedSpriteId;
    const sprites = [
      ...state.sprites.slice(0, index),
      ...created,
      ...state.sprites.slice(index + 1),
    ];
    const firstPart = created[0];
    return {
      next: {
        ...state,
        sprites,
        focusedSpriteId: firstPart ? firstPart.id : previousFocus,
      },
      undo: (current) => ({
        ...current,
        sprites: insertAt(
          current.sprites.filter((sprite) => !createdIds.has(sprite.id)),
          index,
          previous,
        ),
        focusedSpriteId: previousFocus,
      }),
    };
  });
}

/**
 * Collapse two or more sprites into one. `merged` comes from
 * `regionOps.planMerge`; the merged sprite lands at the position of the
 * earliest sprite it consumed, and undo puts every original back at its index.
 */
export function mergeRegions(
  spriteIds: readonly string[],
  merged: NewSpriteInput,
): Command<AppState> {
  const mergedSprite = createSprite(merged);
  return makeCommand('mergeRegions', `Merge ${spriteIds.length} regions`, (state) => {
    const wanted = new Set(spriteIds);
    const removed: { index: number; sprite: SpriteData }[] = [];
    state.sprites.forEach((sprite, index) => {
      if (wanted.has(sprite.id)) removed.push({ index, sprite });
    });
    const first = removed[0];
    if (removed.length < 2 || !first) return null;
    if (state.sprites.some((sprite) => sprite.id === mergedSprite.id)) return null;
    const previousFocus = state.focusedSpriteId;
    const kept = state.sprites.filter((sprite) => !wanted.has(sprite.id));
    return {
      next: {
        ...state,
        sprites: insertAt(kept, first.index, mergedSprite),
        focusedSpriteId: mergedSprite.id,
      },
      undo: (current) => {
        const sprites = current.sprites.filter((sprite) => sprite.id !== mergedSprite.id);
        // Ascending order, so each entry lands back on its original index.
        for (const entry of removed) {
          sprites.splice(Math.min(entry.index, sprites.length), 0, entry.sprite);
        }
        return { ...current, sprites, focusedSpriteId: previousFocus };
      },
    };
  });
}

// ── Alternatives ──────────────────────────────────────────────────────────

export function setActiveAlternative(
  spriteId: string,
  alternativeId: string,
): Command<AppState> {
  return makeCommand('setActiveAlternative', 'Switch alternative', (state) =>
    updateSprite(state, spriteId, (sprite) => {
      if (sprite.activeAlternativeId === alternativeId) return null;
      if (!sprite.alternatives.some((alternative) => alternative.id === alternativeId)) {
        return null;
      }
      return { ...sprite, activeAlternativeId: alternativeId };
    }),
  );
}

export interface AddAlternativeOptions {
  /** Make the new alternative active. Default true. */
  activate?: boolean;
}

/**
 * Append a generated or imported alternative. Existing alternatives — the
 * immutable baseline included — are never touched (`AGENTS.md:113`).
 */
export function addAlternative(
  spriteId: string,
  alternative: SpriteAlternative,
  options: AddAlternativeOptions = {},
): Command<AppState> {
  const activate = options.activate ?? true;
  const label = alternative.kind === 'imported' ? 'Import alternative' : 'Add alternative';
  return makeCommand('addAlternative', label, (state) =>
    updateSprite(state, spriteId, (sprite) => {
      if (sprite.alternatives.some((candidate) => candidate.id === alternative.id)) return null;
      return {
        ...sprite,
        alternatives: [...sprite.alternatives, alternative],
        activeAlternativeId: activate ? alternative.id : sprite.activeAlternativeId,
      };
    }),
  );
}

// ── Options ───────────────────────────────────────────────────────────────

const OPTION_LABELS: Record<keyof ProcessingOptions, string> = {
  backgroundTolerance: 'background tolerance',
  minSpriteSize: 'minimum sprite size',
  padding: 'padding',
  mergeGap: 'merge gap',
  exportScale: 'export scale',
  edgeTrim: 'edge trim',
  innerStroke: 'inner stroke',
  removeEnclosedBackground: 'enclosed background removal',
  squareCropMode: 'square crop mode',
};

function formatOptionValue(value: ProcessingOptions[keyof ProcessingOptions]): string {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return String(value);
}

export function setOption<K extends keyof ProcessingOptions>(
  key: K,
  value: ProcessingOptions[K],
): Command<AppState> {
  const label = `Set ${OPTION_LABELS[key]} to ${formatOptionValue(value)}`;
  return makeCommand(
    'setOption',
    label,
    (state) => {
      const previous = state.options[key];
      if (Object.is(previous, value)) return null;
      const options: ProcessingOptions = { ...state.options };
      options[key] = value;
      return {
        next: { ...state, options },
        undo: (current) => {
          const restored: ProcessingOptions = { ...current.options };
          restored[key] = previous;
          return { ...current, options: restored };
        },
      };
    },
    // A range input fires on every native `input` event: one drag, one step.
    `setOption:${key}`,
  );
}

// ── Gesture builders ──────────────────────────────────────────────────────
//
// Geometry commands need pixels, and only the UI can produce them. These
// builders do the geometry (via `regionOps`), hand the caller each
// `CropRequest`, and fold the answers into a finished command — so a UI call
// site stays one line and can never forget to refresh a crop.
//
// The fulfiller runs here, at construction time, never inside `apply`, which
// keeps the command itself pure and re-appliable for redo.

/** Renders a crop request from the source image. Supplied by the UI. */
export type CropFulfiller = (request: CropRequest) => CropImage;

/** Smallest region side a drag may produce, in source pixels. */
export const MIN_REGION_SIZE = 4;

function boundsOf(state: AppState): Rect | null {
  const source = state.source;
  if (!source) return null;
  return { x: 0, y: 0, width: source.width, height: source.height };
}

function findSprite(state: AppState, spriteId: string): SpriteData | null {
  return state.sprites.find((sprite) => sprite.id === spriteId) ?? null;
}

/** Draw a new region. Returns null when there is no source image to crop from. */
export function buildAddRegionCommand(
  state: AppState,
  rect: Rect,
  fulfil: CropFulfiller,
  name?: string,
): Command<AppState> | null {
  const bounds = boundsOf(state);
  if (!bounds) return null;
  const id = nextRegionId();
  const plan = planAddRegion(rect, bounds, id);
  return addRegion({
    id,
    name: name ?? `region_${state.sprites.length + 1}`,
    region: plan.region,
    crop: fulfil(plan.request),
  });
}

/** Drag a handle by (dx, dy) in source pixels. */
export function buildResizeCommand(
  state: AppState,
  spriteId: string,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  fulfil: CropFulfiller,
  minSize: number = MIN_REGION_SIZE,
): Command<AppState> | null {
  const bounds = boundsOf(state);
  const sprite = findSprite(state, spriteId);
  if (!bounds || !sprite) return null;
  const plan = planResize(sprite.region, handle, dx, dy, bounds, minSize);
  return resizeRegion(spriteId, plan.region, fulfil(plan.request));
}

/** Translate a region by (dx, dy) in source pixels. */
export function buildMoveCommand(
  state: AppState,
  spriteId: string,
  dx: number,
  dy: number,
  fulfil: CropFulfiller,
): Command<AppState> | null {
  const bounds = boundsOf(state);
  const sprite = findSprite(state, spriteId);
  if (!bounds || !sprite) return null;
  const plan = planMove(sprite.region, dx, dy, bounds);
  if (plan.region.x === sprite.region.x && plan.region.y === sprite.region.y) return null;
  return moveRegion(spriteId, { x: plan.region.x, y: plan.region.y }, fulfil(plan.request));
}

/** Cut a region at a source-space coordinate on the given axis. */
export function buildSplitCommand(
  state: AppState,
  spriteId: string,
  axis: SplitAxis,
  at: number,
  fulfil: CropFulfiller,
): Command<AppState> | null {
  const sprite = findSprite(state, spriteId);
  if (!sprite) return null;
  const span = axis === 'vertical' ? sprite.region.width : sprite.region.height;
  if (span < 2) return null;
  const ids: [string, string] = [nextRegionId(), nextRegionId()];
  const plan = planSplit(sprite.region, axis, at, ids);
  return splitRegion(spriteId, axis, plan.at, [
    {
      id: ids[0],
      name: `${sprite.name}_a`,
      region: plan.parts[0],
      crop: fulfil(plan.requests[0]),
      selected: sprite.selected,
    },
    {
      id: ids[1],
      name: `${sprite.name}_b`,
      region: plan.parts[1],
      crop: fulfil(plan.requests[1]),
      selected: sprite.selected,
    },
  ]);
}

/** Collapse two or more sprites into their bounding region. */
export function buildMergeCommand(
  state: AppState,
  spriteIds: readonly string[],
  fulfil: CropFulfiller,
): Command<AppState> | null {
  const sprites = spriteIds
    .map((spriteId) => findSprite(state, spriteId))
    .filter((sprite): sprite is SpriteData => sprite !== null);
  const first = sprites[0];
  if (sprites.length < 2 || !first) return null;
  const id = nextRegionId();
  const plan = planMerge(
    sprites.map((sprite) => sprite.region),
    id,
  );
  return mergeRegions(
    sprites.map((sprite) => sprite.id),
    {
      id,
      name: first.name,
      region: plan.region,
      crop: fulfil(plan.request),
      selected: sprites.some((sprite) => sprite.selected),
    },
  );
}
