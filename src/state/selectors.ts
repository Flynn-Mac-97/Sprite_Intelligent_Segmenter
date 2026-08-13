/**
 * Reads over `AppState`. Pure functions only — no store import, so they can be
 * used from `useStore(selector)`, from a test, or on a raw state snapshot.
 *
 * Derived collections are memoised per state object. Because the store only
 * ever swaps state immutably, the memo also keeps the returned array's identity
 * stable between unrelated updates, which lets `React.memo` bail out.
 *
 * Parameterised reads are curried (`spriteById(id)`) so they drop straight into
 * `useStore(...)`.
 */

import type { SpriteAlternative, SpriteData, SpriteRegion } from '../core/contracts';
import type { AppState, HistoryInfo, JobState, SourceImage } from './store';

function memoizePerState<T>(compute: (state: AppState) => T): (state: AppState) => T {
  const cache = new WeakMap<AppState, { value: T }>();
  return (state) => {
    const hit = cache.get(state);
    if (hit) return hit.value;
    const value = compute(state);
    cache.set(state, { value });
    return value;
  };
}

// ── Source and job ────────────────────────────────────────────────────────

export function selectSource(state: AppState): SourceImage | null {
  return state.source;
}

export function selectHasSource(state: AppState): boolean {
  return state.source !== null;
}

export function selectSourceBounds(state: AppState): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const source = state.source;
  return { x: 0, y: 0, width: source?.width ?? 0, height: source?.height ?? 0 };
}

export function selectJob(state: AppState): JobState {
  return state.job;
}

export function selectIsBusy(state: AppState): boolean {
  return state.job.status === 'running';
}

/** 0–100, ready for a progress readout. */
export function selectProgressPercent(state: AppState): number {
  return Math.round(Math.min(1, Math.max(0, state.job.ratio)) * 100);
}

export function selectOptions(state: AppState) {
  return state.options;
}

// ── Sprites ───────────────────────────────────────────────────────────────

export function selectSprites(state: AppState): SpriteData[] {
  return state.sprites;
}

export function selectSpriteCount(state: AppState): number {
  return state.sprites.length;
}

export const selectSelectedSprites = memoizePerState((state) =>
  state.sprites.filter((sprite) => sprite.selected),
);

export function selectSelectedCount(state: AppState): number {
  let count = 0;
  for (const sprite of state.sprites) if (sprite.selected) count += 1;
  return count;
}

export function selectAllSelected(state: AppState): boolean {
  return state.sprites.length > 0 && state.sprites.every((sprite) => sprite.selected);
}

/** Sprites the export will emit: the selected ones, in list order. */
export const selectExportSprites = selectSelectedSprites;

export function selectCanExport(state: AppState): boolean {
  return !selectIsBusy(state) && selectSelectedCount(state) > 0;
}

export const selectRegions = memoizePerState((state): SpriteRegion[] =>
  state.sprites.map((sprite) => sprite.region),
);

export function spriteById(spriteId: string | null): (state: AppState) => SpriteData | null {
  return (state) => {
    if (!spriteId) return null;
    return state.sprites.find((sprite) => sprite.id === spriteId) ?? null;
  };
}

export function spriteIndexById(spriteId: string | null): (state: AppState) => number {
  return (state) => (spriteId ? state.sprites.findIndex((sprite) => sprite.id === spriteId) : -1);
}

export function selectFocusedSprite(state: AppState): SpriteData | null {
  return spriteById(state.focusedSpriteId)(state);
}

export function selectFocusedSpriteId(state: AppState): string | null {
  return state.focusedSpriteId;
}

// ── Alternatives ──────────────────────────────────────────────────────────

export function selectActiveAlternative(sprite: SpriteData): SpriteAlternative | null {
  return (
    sprite.alternatives.find(
      (alternative) => alternative.id === sprite.activeAlternativeId,
    ) ?? null
  );
}

/** The untouched detected crop (`AGENTS.md:113`). */
export function selectBaselineAlternative(sprite: SpriteData): SpriteAlternative | null {
  return (
    sprite.alternatives.find((alternative) => alternative.id === sprite.baselineId) ?? null
  );
}

export function selectAlternativeCount(sprite: SpriteData): number {
  return sprite.alternatives.length;
}

export function selectHasGenerated(sprite: SpriteData): boolean {
  return sprite.alternatives.some((alternative) => alternative.kind !== 'original');
}

export function activeAlternativeOf(
  spriteId: string | null,
): (state: AppState) => SpriteAlternative | null {
  return (state) => {
    const sprite = spriteById(spriteId)(state);
    return sprite ? selectActiveAlternative(sprite) : null;
  };
}

// ── History ───────────────────────────────────────────────────────────────

export function selectUndoLabel(history: HistoryInfo): string {
  return history.canUndo && history.undoLabel ? `Undo ${history.undoLabel}` : 'Undo';
}

export function selectRedoLabel(history: HistoryInfo): string {
  return history.canRedo && history.redoLabel ? `Redo ${history.redoLabel}` : 'Redo';
}
