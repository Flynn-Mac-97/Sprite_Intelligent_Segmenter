/**
 * The sprite-grid keyboard map, as executable assertions.
 *
 * `src/ui/PRINCIPLES.md` publishes a keyboard table and TARGET.md outcome 2
 * fails if "a mouse is needed anywhere". Every row of that table's *Sprite
 * grid* section gets a test here:
 *
 *   ← ↑ ↓ →   roving focus, ↓/↑ by one visual row     ✔ below
 *   Home/End  first / last sprite                     ✔ below
 *   PgUp/PgDn three rows                              ✔ below
 *   Enter     open the sprite viewer                  ✔ below
 *   Space     toggle "include in export"              ✔ below
 *   F2        edit the name in place                  ✔ below (see the note in
 *             (Enter commits, Escape reverts)           that test about focus)
 *   [ / ]     previous / next alternative             ✔ below
 *   Del/Bksp  delete the sprite                       ✔ below
 *
 * The assertions are on the *roving tabindex* and on the store, not on the
 * pixels: what a card paints needs a 2D context, which jsdom does not have.
 */
import { fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { store } from '../../src/state/store';
import {
  cardFor,
  cards,
  focusCard,
  grid,
  makeSprites,
  press,
  queryDialog,
  renderApp,
  resetStore,
} from '../support/harness';

/** 16 sprites so a four-column layout has four full rows to move around in. */
const SPRITE_COUNT = 16;

function focusedCardId(): string | null {
  const active = document.activeElement;
  return active instanceof HTMLElement ? active.getAttribute('data-sprite-id') : null;
}

/** The single cell in the tab order — APG's roving tabindex, checked exactly. */
function rovingCardId(): string | null {
  const roving = cards().filter((card) => card.tabIndex === 0);
  expect(roving).toHaveLength(1);
  return roving[0]?.getAttribute('data-sprite-id') ?? null;
}

/** Focus and the roving tabindex must never disagree. */
function expectAt(index: number): void {
  const expected = `sprite-${index}`;
  expect(focusedCardId()).toBe(expected);
  expect(rovingCardId()).toBe(expected);
}

function nameInput(spriteId: string): HTMLInputElement {
  const input = cardFor(spriteId).querySelector<HTMLInputElement>(`[data-name-input="${spriteId}"]`);
  if (!input) throw new Error(`sprite ${spriteId} has no name field`);
  return input;
}

describe('sprite grid — keyboard map', () => {
  beforeEach(() => {
    resetStore();
  });

  it('renders a multi-column grid, so "one visual row" is a real distance', async () => {
    const view = await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    // Every spatial assertion below depends on this: at one column, ↓ and →
    // would be the same key and the mapping claim would be untested.
    expect(view.columns()).toBeGreaterThan(1);
    expect(grid().getAttribute('aria-rowcount')).toBe(
      String(Math.ceil(SPRITE_COUNT / view.columns())),
    );
    expect(cards()).toHaveLength(SPRITE_COUNT);
  });

  it('→ and ← walk along the row and wrap into the next one at the ends', async () => {
    const view = await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    const columns = view.columns();

    focusCard('sprite-0');
    expectAt(0);

    press('ArrowRight');
    expectAt(1);

    // Walk to the last cell of the first row, then one more: the row wraps.
    for (let step = 1; step < columns - 1; step++) press('ArrowRight');
    expectAt(columns - 1);
    press('ArrowRight');
    expectAt(columns);

    // And back the other way over the same boundary.
    press('ArrowLeft');
    expectAt(columns - 1);
  });

  it('clamps at both ends instead of wrapping past the sheet', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-0');
    press('ArrowLeft');
    expectAt(0);

    focusCard(`sprite-${SPRITE_COUNT - 1}`);
    press('ArrowRight');
    expectAt(SPRITE_COUNT - 1);
    press('ArrowDown');
    expectAt(SPRITE_COUNT - 1);
  });

  it('↓ and ↑ move by one visual row', async () => {
    const view = await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    const columns = view.columns();

    focusCard('sprite-1');
    press('ArrowDown');
    expectAt(1 + columns);
    press('ArrowDown');
    expectAt(1 + columns * 2);
    press('ArrowUp');
    expectAt(1 + columns);
  });

  it('Home and End jump to the first and last sprite', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-5');
    press('End');
    expectAt(SPRITE_COUNT - 1);
    press('Home');
    expectAt(0);
  });

  it('PageDown and PageUp move three rows', async () => {
    const view = await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    const columns = view.columns();

    focusCard('sprite-0');
    press('PageDown');
    expectAt(Math.min(SPRITE_COUNT - 1, columns * 3));

    focusCard(`sprite-${SPRITE_COUNT - 1}`);
    press('PageUp');
    expectAt(Math.max(0, SPRITE_COUNT - 1 - columns * 3));
  });

  it('Space toggles "include in export" and the header count follows', async () => {
    const view = await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-2');
    expect(store.getState().sprites[2]?.selected).toBe(true);

    press(' ');

    expect(store.getState().sprites[2]?.selected).toBe(false);
    expect(cardFor('sprite-2').dataset['selected']).toBeUndefined();
    expect(view.container.textContent).toContain(`${SPRITE_COUNT - 1} selected for export`);
    // Undoable, like every other state change (outcome 2).
    expect(store.getHistory().undoLabel).toBe('Toggle sprite selection');

    press(' ');
    expect(store.getState().sprites[2]?.selected).toBe(true);
  });

  it('Enter opens the sprite viewer on the focused sprite', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    expect(queryDialog()).toBeNull();

    focusCard('sprite-3');
    press('Enter');

    const dialog = queryDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('hero_04');
  });

  it('F2 selects the name in place; Enter commits and Escape reverts', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-4');
    press('F2');

    // The app's F2 handler calls `select()` on the card's name field. jsdom
    // implements the selection but not the focus move a browser performs on
    // `select()`, so the *selection* is what is asserted here and the field is
    // then driven directly — the commit/revert logic below is the app's own.
    const input = nameInput('sprite-4');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('hero_05'.length);

    fireEvent.change(input, { target: { value: 'walk_cycle_01' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(store.getState().sprites[4]?.name).toBe('walk_cycle_01');
    expect(store.getHistory().undoLabel).toBe('Rename sprite to "walk_cycle_01"');

    // Escape puts the draft back to the committed value and dispatches nothing.
    press('F2');
    const reopened = nameInput('sprite-4');
    fireEvent.change(reopened, { target: { value: 'typo' } });
    expect(reopened.value).toBe('typo');
    fireEvent.keyDown(reopened, { key: 'Escape' });

    expect(nameInput('sprite-4').value).toBe('walk_cycle_01');
    expect(store.getState().sprites[4]?.name).toBe('walk_cycle_01');
  });

  it('[ and ] step alternatives in both directions and wrap', async () => {
    const sprites = makeSprites(SPRITE_COUNT, { alternatives: 3 });
    await renderApp({ sprites });

    focusCard('sprite-6');
    expect(cardFor('sprite-6').textContent).toContain('1/3');

    press(']');
    expect(store.getState().sprites[6]?.activeAlternativeId).toBe('sprite-6#alt-1');
    expect(cardFor('sprite-6').textContent).toContain('2/3');

    press('[');
    expect(store.getState().sprites[6]?.activeAlternativeId).toBe('sprite-6#alt-0');

    // Wraps rather than sticking at the ends.
    press('[');
    expect(store.getState().sprites[6]?.activeAlternativeId).toBe('sprite-6#alt-2');
  });

  it('does not step alternatives on a sprite that has only one', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-6');
    press(']');

    expect(store.getState().sprites[6]?.activeAlternativeId).toBe('sprite-6#alt-0');
    expect(store.getHistory().canUndo).toBe(false);
  });

  it('Delete removes the focused sprite and moves the roving index on', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-2');
    press('Delete');

    const state = store.getState();
    expect(state.sprites).toHaveLength(SPRITE_COUNT - 1);
    expect(state.sprites.some((sprite) => sprite.id === 'sprite-2')).toBe(false);
    expect(state.focusedSpriteId).toBe('sprite-3');
    expect(rovingCardId()).toBe('sprite-3');
  });

  /**
   * Regression guard, found by this suite on its first run.
   *
   * `SpriteGrid.onKeyDown` used to raise `wantFocusRef` only inside `moveTo`,
   * so the Delete branch moved the roving tabindex without asking the layout
   * effect to follow it. The card holding focus is unmounted in the same
   * commit, so the browser dropped focus on `<body>`: a keyboard-only operator
   * deleting a mis-detection lost their place and had to Tab in from the top
   * again. Deleting is the most common correction there is, and TARGET.md
   * outcome 2 fails on "mouse needed anywhere" — so this assertion stays.
   */
  it('Delete leaves keyboard focus on the next sprite rather than on <body>', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-2');
    press('Delete');

    expect(document.activeElement).not.toBe(document.body);
    expect(focusedCardId()).toBe('sprite-3');
  });

  it('Backspace removes the focused sprite too', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });

    focusCard('sprite-9');
    press('Backspace');

    expect(store.getState().sprites.some((sprite) => sprite.id === 'sprite-9')).toBe(false);
  });
});
