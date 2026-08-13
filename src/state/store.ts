/**
 * Application store + undo/redo history (TARGET.md outcome 2: "all state
 * changes undo/redo", pass line "undo/redo restores identical pixels").
 *
 * Design notes
 * - The state is a plain immutable tree. Every update rebuilds only the nodes
 *   on the path it touches, so untouched sprites and every `ImageBitmap` keep
 *   their identity — that is what makes undo restore *identical pixels* rather
 *   than recomputed ones.
 * - Undoable changes go through `dispatch(command)`. Non-undoable ones (worker
 *   results, progress ticks) go through `replace(next)`.
 * - `dispatch` ignores commands that leave the state reference unchanged, so a
 *   no-op never parks a dead step on the undo stack.
 * - Continuous gestures coalesce (see `COALESCE_WINDOW_MS`) so one drag of a
 *   slider or one held arrow key costs one undo step, not ninety.
 */

import { useSyncExternalStore } from 'react';
import {
  DEFAULT_OPTIONS,
  type Command,
  type PipelineStage,
  type ProcessingOptions,
  type SpriteData,
} from '../core/contracts';

// ── State ─────────────────────────────────────────────────────────────────

export interface SourceImage {
  name: string;
  width: number;
  height: number;
  /** SHA-256 of the imported file bytes; travels into the manifest. */
  hash: string;
  bitmap: ImageBitmap;
}

export interface JobState {
  status: 'idle' | 'running' | 'done' | 'error';
  stage?: PipelineStage;
  /** 0–1, monotonically non-decreasing within a job. */
  ratio: number;
  message?: string;
}

export interface AppState {
  source: SourceImage | null;
  sprites: SpriteData[];
  options: ProcessingOptions;
  focusedSpriteId: string | null;
  job: JobState;
}

export interface HistoryInfo {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
}

export const IDLE_JOB: JobState = { status: 'idle', ratio: 0 };

export function createInitialState(): AppState {
  return {
    source: null,
    sprites: [],
    options: { ...DEFAULT_OPTIONS },
    focusedSpriteId: null,
    job: { ...IDLE_JOB },
  };
}

/**
 * Depth of the undo stack. Commands hold the bitmaps they displaced, so an
 * unbounded history would pin every crop ever edited in memory; 200 steps is
 * far past any realistic correction session on the reference machine.
 */
export const HISTORY_LIMIT = 200;

/**
 * Two commands that edit the same thing this close together are one gesture.
 *
 * A `type="range"` input fires React's `onChange` on every native `input`
 * event, and a held arrow key auto-repeats, so without this a single slider
 * drag would push ~90 steps — burying (and, at `HISTORY_LIMIT`, evicting) the
 * operator's real region edits, and making Ctrl+Z rewind one tick of a drag
 * instead of the drag. Coalescing lives here rather than in the UI so it holds
 * for every caller, and in the store rather than in the factories so a command
 * never needs to know whether it is part of a gesture.
 */
export const COALESCE_WINDOW_MS = 400;

/**
 * A command that declares *what* it edits. Adjacent commands sharing a key are
 * merged into one undo step. The key is an identity, not gesture state: it says
 * "this edits option `padding`" or "this edits sprite `s3`", nothing more.
 */
export interface CoalescableCommand<S> extends Command<S> {
  readonly coalesceKey?: string;
}

function coalesceKeyOf(command: Command<AppState>): string | null {
  const key = (command as CoalescableCommand<AppState>).coalesceKey;
  return typeof key === 'string' && key.length > 0 ? key : null;
}

/**
 * Fold `incoming` into the entry already on the stack: the merged step applies
 * like the newest command but inverts like the oldest, so one undo returns to
 * the value the gesture started from. Chaining keeps that original inverse
 * because `previous` is itself already merged.
 */
function coalesceCommands(
  previous: Command<AppState>,
  incoming: Command<AppState>,
): CoalescableCommand<AppState> {
  const key = coalesceKeyOf(incoming);
  return {
    kind: incoming.kind,
    label: incoming.label,
    coalesceKey: key ?? undefined,
    apply: (state) => incoming.apply(state),
    invert: (state) => previous.invert(state),
  };
}

export interface Store {
  getState(): AppState;
  getHistory(): HistoryInfo;
  subscribe(listener: () => void): () => void;
  /** Apply a command and push it onto the undo stack. */
  dispatch(command: Command<AppState>): void;
  /** Swap the state without touching history (analysis results, progress). */
  replace(next: AppState): void;
  undo(): void;
  redo(): void;
  clearHistory(): void;
}

const EMPTY_HISTORY: HistoryInfo = { canUndo: false, canRedo: false };

export function createStore(initial: AppState = createInitialState()): Store {
  let state = initial;
  let history: HistoryInfo = EMPTY_HISTORY;
  const done: Command<AppState>[] = [];
  const undone: Command<AppState>[] = [];
  const listeners = new Set<() => void>();

  // The open gesture: what the top entry edits, and when it last grew.
  let openKey: string | null = null;
  let openAt = Number.NEGATIVE_INFINITY;

  function closeGesture(): void {
    openKey = null;
    openAt = Number.NEGATIVE_INFINITY;
  }

  function notify(): void {
    for (const listener of [...listeners]) listener();
  }

  function refreshHistory(): void {
    // Rebuilt only when a stack changes, so `getHistory` stays reference-stable
    // between changes — required by useSyncExternalStore.
    const undoLabel = done[done.length - 1]?.label;
    const redoLabel = undone[undone.length - 1]?.label;
    history = {
      canUndo: done.length > 0,
      canRedo: undone.length > 0,
      undoLabel,
      redoLabel,
    };
  }

  return {
    getState: () => state,
    getHistory: () => history,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispatch(command) {
      const next = command.apply(state);
      if (next === state) return; // no-op: never occupies an undo step
      state = next;

      const key = coalesceKeyOf(command);
      const at = Date.now();
      const top = done[done.length - 1];
      const continues =
        key !== null && top !== undefined && key === openKey && at - openAt <= COALESCE_WINDOW_MS;

      if (continues && top) {
        done[done.length - 1] = coalesceCommands(top, command);
      } else {
        done.push(command);
        if (done.length > HISTORY_LIMIT) done.shift();
      }
      openKey = key;
      openAt = at;

      undone.length = 0;
      refreshHistory();
      notify();
    },

    replace(next) {
      if (next === state) return;
      state = next;
      closeGesture();
      notify();
    },

    undo() {
      const command = done.pop();
      closeGesture(); // never merge across an undo
      if (!command) return;
      state = command.invert(state);
      undone.push(command);
      refreshHistory();
      notify();
    },

    redo() {
      const command = undone.pop();
      closeGesture();
      if (!command) return;
      state = command.apply(state);
      done.push(command);
      refreshHistory();
      notify();
    },

    clearHistory() {
      closeGesture();
      if (done.length === 0 && undone.length === 0) return;
      done.length = 0;
      undone.length = 0;
      history = EMPTY_HISTORY;
      notify();
    },
  };
}

/** The one store the app talks to. */
export const store: Store = createStore();

// ── React bindings ────────────────────────────────────────────────────────

/**
 * Subscribe to the store.
 *
 * The snapshot handed to React is the state object itself, so the selector can
 * return anything at all — including a fresh object — without risking the
 * "getSnapshot should be cached" loop. Re-render cost stays low because
 * immutable updates preserve the identity of untouched sprites, letting
 * `React.memo` bail out downstream.
 */
export function useStore<T>(selector: (state: AppState) => T): T {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return selector(state);
}

export function useHistory(): HistoryInfo {
  return useSyncExternalStore(store.subscribe, store.getHistory, store.getHistory);
}
