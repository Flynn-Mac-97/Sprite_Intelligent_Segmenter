/**
 * Render helpers for the DOM suite.
 *
 * Every test here drives the *whole* `<App />`, not an isolated panel. That is
 * deliberate: TARGET.md outcome 2's dialog claim is "Tab and Shift+Tab stay
 * inside", and a panel rendered on its own has almost nothing outside it to
 * escape to. With the shell mounted there are header buttons, option sliders,
 * a region overlay and a toolbar sitting one Tab away, so containment is a
 * real assertion rather than a tautology.
 *
 * State is seeded through the store's public API — the same `replace` the
 * pipeline uses when a run finishes — so no test needs a worker or a decoder.
 */
import { act, fireEvent, render, type RenderResult } from '@testing-library/react';
import type { SpriteAlternative, SpriteData } from '../../src/core/contracts';
import { createInitialState, store, type AppState, type SourceImage } from '../../src/state/store';
import { App } from '../../src/ui/App';

// ── Fixtures ──────────────────────────────────────────────────────────────

/** Anything the UI only ever hands to `drawImage`, which draws nothing here. */
function stubBitmap(): HTMLCanvasElement {
  return document.createElement('canvas');
}

function alternative(spriteId: string, index: number): SpriteAlternative {
  return {
    id: `${spriteId}#alt-${index}`,
    label: index === 0 ? 'Original' : `Variant ${index}`,
    kind: index === 0 ? 'original' : 'generated',
    bitmap: stubBitmap(),
    width: 32,
    height: 32,
    createdAt: 1_700_000_000_000 + index,
  };
}

export interface SpriteOptions {
  /** How many alternatives the sprite carries. Default 1. */
  alternatives?: number;
  /** Included in the export. Default true. */
  selected?: boolean;
}

/**
 * One sprite laid out on a notional 8-across sheet, so the region rectangles
 * the workspace overlay draws are distinct and ordered like the grid.
 */
export function makeSprite(index: number, options: SpriteOptions = {}): SpriteData {
  const id = `sprite-${index}`;
  const count = Math.max(1, options.alternatives ?? 1);
  const alternatives = Array.from({ length: count }, (_, alt) => alternative(id, alt));
  const baseline = alternatives[0];
  if (!baseline) throw new Error('a sprite needs at least one alternative');
  return {
    id,
    name: `hero_${String(index + 1).padStart(2, '0')}`,
    region: {
      id: `region-${index}`,
      x: (index % 8) * 32,
      y: Math.floor(index / 8) * 32,
      width: 32,
      height: 32,
      pixelCount: 1024,
      origin: 'detected',
    },
    baselineId: baseline.id,
    alternatives,
    activeAlternativeId: baseline.id,
    selected: options.selected ?? true,
  };
}

export function makeSprites(count: number, options: SpriteOptions = {}): SpriteData[] {
  return Array.from({ length: count }, (_, index) => makeSprite(index, options));
}

export function makeSource(): SourceImage {
  return {
    name: 'hero_sheet.png',
    width: 256,
    height: 256,
    hash: 'a'.repeat(64),
    // The UI only measures it and hands it to `drawImage`.
    bitmap: { width: 256, height: 256, close: () => {} } as unknown as ImageBitmap,
  };
}

// ── Store ─────────────────────────────────────────────────────────────────

/** The store is a module singleton; every test starts from a known state. */
export function resetStore(): void {
  store.replace(createInitialState());
  store.clearHistory();
}

export function seedStore(sprites: SpriteData[], withSource: boolean): void {
  const state: AppState = {
    ...createInitialState(),
    source: withSource ? makeSource() : null,
    sprites,
    focusedSpriteId: sprites[0]?.id ?? null,
  };
  store.replace(state);
  store.clearHistory();
}

// ── Rendering ─────────────────────────────────────────────────────────────

export interface HarnessOptions {
  sprites?: SpriteData[];
  /** Seed a loaded sheet. Defaults to true when sprites are supplied. */
  source?: boolean;
}

export interface Harness extends RenderResult {
  /** Number of grid columns the layout actually produced, read off the grid. */
  columns(): number;
}

/**
 * Lets every `setTimeout(…, 0)` land: the grid, the region overlay and the
 * capability probe all defer their first populated render by one tick so the
 * import transition does not commit everything in a single task.
 */
export async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

export async function renderApp(options: HarnessOptions = {}): Promise<Harness> {
  const sprites = options.sprites ?? [];
  seedStore(sprites, options.source ?? sprites.length > 0);
  const view = render(<App />);
  await flush();
  return Object.assign(view, {
    columns: () => Number(grid().getAttribute('aria-colcount') ?? '1'),
  });
}

// ── Queries ───────────────────────────────────────────────────────────────

export function grid(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[role="grid"]');
  if (!element) throw new Error('the sprite grid is not mounted');
  return element;
}

export function cards(): HTMLElement[] {
  return [...grid().querySelectorAll<HTMLElement>('[data-sprite-id]')];
}

export function cardFor(spriteId: string): HTMLElement {
  const card = grid().querySelector<HTMLElement>(`[data-sprite-id="${spriteId}"]`);
  if (!card) throw new Error(`sprite ${spriteId} has no card in the grid`);
  return card;
}

export function queryDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

export function dialog(): HTMLElement {
  const element = queryDialog();
  if (!element) throw new Error('no dialog is open');
  return element;
}

/** Buttons, fields and roving-tabindex cells — everything Tab can reach. */
const FOCUSABLE =
  'a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"]):not([tabindex=""])';

export function focusableElements(root: ParentNode = document.body): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)];
}

// ── Interaction ───────────────────────────────────────────────────────────

/**
 * A key press on whatever holds focus, which is how the app receives them:
 * the grid, the region overlay and the viewer all listen on a container and
 * read `event.key` off the bubbled event.
 */
export function press(key: string, init: KeyboardEventInit = {}): void {
  const target = document.activeElement ?? document.body;
  fireEvent.keyDown(target, { key, ...init });
}

export function focusCard(spriteId: string): HTMLElement {
  const card = cardFor(spriteId);
  act(() => {
    card.focus();
  });
  return card;
}

export function clickButton(label: string | RegExp): void {
  const match = (text: string): boolean =>
    typeof label === 'string' ? text.includes(label) : label.test(text);
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) =>
    match(candidate.textContent ?? ''),
  );
  if (!button) throw new Error(`no button matching ${String(label)}`);
  fireEvent.click(button);
}
