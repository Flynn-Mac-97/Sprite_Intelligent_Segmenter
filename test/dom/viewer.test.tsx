/**
 * The W3C APG modal-dialog contract for the sprite viewer, as executable tests.
 *
 * TARGET.md outcome 2 pass line: "viewer contains Tab, Escape closes, focus
 * returns to trigger"; the fail line is "focus escapes viewer". `PRINCIPLES.md`
 * claims all four APG properties for `SpriteViewer.tsx` and cites a manual
 * Chrome session as the evidence. These tests replace that prose:
 *
 *   1. focus moves into the dialog on open;
 *   2. Tab and Shift+Tab cycle inside it and never reach the app behind;
 *   3. Escape closes it;
 *   4. focus returns to the exact element that opened it — and specifically not
 *      to `<body>`, which is the regression `ResultsPanel.closeViewer` patched
 *      with a timer and which nothing was asserting.
 *
 * Focus, tab order and `document.activeElement` are real jsdom behaviour, not
 * stubs (see `test/support/setup.ts`), so these assertions mean what they say.
 * What is *not* claimed here: the canvas the dialog paints (no 2D context in
 * jsdom) and the visual scrim.
 */
import { waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';

import { store } from '../../src/state/store';
import {
  cardFor,
  dialog,
  focusableElements,
  focusCard,
  grid,
  makeSprites,
  press,
  queryDialog,
  renderApp,
  resetStore,
} from '../support/harness';

const SPRITE_COUNT = 8;

function activeElement(): Element | null {
  return document.activeElement;
}

function insideDialog(): boolean {
  const open = queryDialog();
  const active = activeElement();
  return open !== null && active !== null && open.contains(active);
}

/**
 * Opens the viewer the way a keyboard user does — Enter on the focused card —
 * and hands back the element that opened it, which APG says focus must return
 * to on close.
 */
async function openViewer(spriteId: string): Promise<HTMLElement> {
  const trigger = focusCard(spriteId);
  press('Enter');
  await waitFor(() => {
    expect(queryDialog()).not.toBeNull();
  });
  return trigger;
}

describe('sprite viewer — APG modal dialog', () => {
  let user: UserEvent;

  beforeEach(() => {
    resetStore();
    user = userEvent.setup();
  });

  it('moves focus into the dialog when it opens', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    const trigger = await openViewer('sprite-1');

    await waitFor(() => {
      expect(insideDialog()).toBe(true);
    });
    // The three failure modes this replaces: focus left behind on the trigger,
    // focus never moved at all, focus dropped on the document.
    expect(activeElement()).not.toBe(trigger);
    expect(activeElement()).not.toBe(document.body);
    expect(activeElement()).not.toBeNull();
  });

  it('Tab cycles inside the dialog and never reaches the app behind it', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    await openViewer('sprite-1');

    const inside = focusableElements(dialog());
    expect(inside.length).toBeGreaterThan(1);

    // Outside the dialog there is a whole app to escape into — header buttons,
    // option sliders, the region overlay, the grid — so this is a real trap
    // test rather than "there was nowhere else to go".
    const outside = focusableElements().filter((element) => !dialog().contains(element));
    expect(outside.length).toBeGreaterThan(5);

    // Two full laps plus a few, so a scope that only holds for one cycle fails.
    for (let step = 0; step < inside.length * 2 + 3; step++) {
      await user.tab();
      expect(queryDialog()).not.toBeNull();
      expect(insideDialog()).toBe(true);
      expect(outside).not.toContain(activeElement());
    }
  });

  it('Shift+Tab cycles inside the dialog too', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    await openViewer('sprite-1');

    const inside = focusableElements(dialog());
    const outside = focusableElements().filter((element) => !dialog().contains(element));

    for (let step = 0; step < inside.length * 2 + 3; step++) {
      await user.tab({ shift: true });
      expect(insideDialog()).toBe(true);
      expect(outside).not.toContain(activeElement());
    }
  });

  it('hides the rest of the page from assistive tech while it is open', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    await openViewer('sprite-1');

    // APG: "content outside the dialog is inert". react-aria marks every
    // subtree outside the modal, so the grid must sit under an aria-hidden
    // ancestor while the dialog is up, and must not once it closes.
    expect(grid().closest('[aria-hidden="true"]')).not.toBeNull();
    expect(dialog().closest('[aria-hidden="true"]')).toBeNull();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(queryDialog()).toBeNull();
    });
    expect(grid().closest('[aria-hidden="true"]')).toBeNull();
  });

  it('Escape closes the dialog', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    await openViewer('sprite-1');

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(queryDialog()).toBeNull();
    });
  });

  it('returns focus to the exact card that opened it', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    const trigger = await openViewer('sprite-5');
    expect(trigger.getAttribute('data-sprite-id')).toBe('sprite-5');

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(activeElement()).toBe(trigger);
    });
    expect(trigger.isConnected).toBe(true);
    expect(trigger.tabIndex).toBe(0);
  });

  /**
   * The regression `ResultsPanel.closeViewer` was patched for: react-aria's own
   * focus-scope restore can land on `<body>` under StrictMode's double mount,
   * which strands a keyboard user outside every landmark. Nothing asserted it
   * until now, so the timer patch could rot silently.
   */
  it('never leaves focus on <body> after the dialog closes', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    await openViewer('sprite-2');

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(queryDialog()).toBeNull();
    });

    // Hold past every retry `closeViewer` schedules (its last one is at 250 ms),
    // so a restore that fires and is then undone still fails this.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 400);
    });

    expect(activeElement()).not.toBe(document.body);
    expect(activeElement()).not.toBeNull();
    expect(document.documentElement.contains(activeElement())).toBe(true);
    expect(activeElement()?.getAttribute('data-sprite-id')).toBe('sprite-2');
  });

  it('closes on the Close button and still returns focus to the card', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    const trigger = await openViewer('sprite-3');

    const close = focusableElements(dialog()).find((element) =>
      (element.textContent ?? '').includes('Close'),
    );
    expect(close).toBeDefined();
    await user.click(close as HTMLElement);

    await waitFor(() => {
      expect(queryDialog()).toBeNull();
    });
    await waitFor(() => {
      expect(activeElement()).toBe(trigger);
    });
  });

  it('← and → step alternatives once focus is on a control inside it', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT, { alternatives: 3 }) });
    await openViewer('sprite-4');

    expect(dialog().textContent).toContain('1/3');
    await user.tab(); // onto the first stepper button, inside `.viewer__inner`

    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(store.getState().sprites[4]?.activeAlternativeId).toBe('sprite-4#alt-1');
    });
    expect(dialog().textContent).toContain('2/3');

    await user.keyboard('{ArrowLeft}');
    await waitFor(() => {
      expect(store.getState().sprites[4]?.activeAlternativeId).toBe('sprite-4#alt-0');
    });
  });

  /**
   * Regression guard, found by this suite on its first run.
   *
   * `PRINCIPLES.md` keyboard map: "Viewer · ← → · Previous / next alternative",
   * with no precondition. The handler used to hang on `.viewer__inner`, a
   * *child* of the element react-aria focuses on open (`.viewer`, the `Dialog`
   * itself, `tabindex="-1"`), and a keydown on the dialog container never
   * reaches a handler bound below it — so the arrows did nothing until the user
   * had Tabbed onto a control, which the published map does not say. The test
   * above passed throughout; only this one caught it.
   */
  it('← and → step alternatives in the state the dialog opens in', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT, { alternatives: 3 }) });
    await openViewer('sprite-4');

    expect(insideDialog()).toBe(true);
    await user.keyboard('{ArrowRight}');

    await waitFor(() => {
      expect(store.getState().sprites[4]?.activeAlternativeId).toBe('sprite-4#alt-1');
    });
  });

  it('opens on the card the user was on, not the first one', async () => {
    await renderApp({ sprites: makeSprites(SPRITE_COUNT) });
    await openViewer('sprite-6');

    expect(dialog().textContent).toContain('hero_07');
    expect(cardFor('sprite-6').getAttribute('data-sprite-id')).toBe('sprite-6');
  });
});
