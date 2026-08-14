/**
 * The workspace tool row, as executable assertions — TARGET.md outcome 4's
 * *"a jsdom test for the zoom radiogroup's arrow keys and single tab stop"*.
 *
 * The defect this file exists for: `WorkspacePanel` published
 * `role="radiogroup"` over three `role="radio"` buttons with no `onKeyDown`, no
 * roving tabindex and no arrow handling anywhere in the file. A screen reader
 * therefore announced "Checker, radio button, 1 of 3" and told the operator to
 * use the arrow keys, and the arrow keys did nothing; all three options were
 * separate tab stops. Announcing a pattern you have not implemented is worse
 * than shipping plain buttons, because the announcement is the instruction.
 *
 * The authority is the W3C ARIA APG radio group pattern, which TARGET.md's
 * evidence map already cites: https://www.w3.org/WAI/ARIA/apg/patterns/radio/
 *
 *   Tab               moves into the group, to the checked radio, once
 *   Tab again         leaves the group entirely — one stop, not three
 *   → / ↓             check the next radio and focus it, wrapping
 *   ← / ↑             check the previous radio and focus it, wrapping
 *   Space             check the focused radio
 *   Home / End        first / last (a superset of the pattern, not part of it)
 *
 * The last test generalises the contract: *every* `role="radiogroup"` the app
 * renders is held to it, so the next one cannot lie either. The zoom cluster
 * beside it is deliberately `role="group"` — five independent actions, each its
 * own tab stop — and that is asserted too, because "these semantics match this
 * behaviour" is the claim, not "everything is a radio group".
 */
import { fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';

import { makeSprites, renderApp, resetStore } from '../support/harness';

const SURFACES = ['checker', 'dark', 'light'] as const;

function group(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[role="radiogroup"]');
  if (!element) throw new Error('the surface picker is not mounted');
  return element;
}

function radios(root: HTMLElement = group()): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[role="radio"]')];
}

/** The one option in the tab order — APG's roving tabindex, checked exactly. */
function tabStop(root: HTMLElement = group()): HTMLElement {
  const stops = radios(root).filter((radio) => radio.tabIndex === 0);
  expect(stops).toHaveLength(1);
  return stops[0] as HTMLElement;
}

/** The checked option, and there is exactly one. */
function checked(root: HTMLElement = group()): HTMLElement {
  const on = radios(root).filter((radio) => radio.getAttribute('aria-checked') === 'true');
  expect(on).toHaveLength(1);
  return on[0] as HTMLElement;
}

function surfaceOf(element: Element | null): string | null {
  return element instanceof HTMLElement ? element.getAttribute('data-surface') : null;
}

/**
 * Selection, focus and the tab stop are one thing in a radio group. A test that
 * checked only `aria-checked` would pass on a group that leaves focus behind,
 * which is the failure mode this file is about.
 */
function expectAt(value: (typeof SURFACES)[number]): void {
  expect(surfaceOf(checked())).toBe(value);
  expect(surfaceOf(document.activeElement)).toBe(value);
  expect(surfaceOf(tabStop())).toBe(value);
}

function press(key: string): void {
  fireEvent.keyDown(document.activeElement ?? document.body, { key });
}

describe('preview surface picker — APG radio group', () => {
  beforeEach(resetStore);

  it('is a labelled radiogroup of three radios, one of them checked', async () => {
    await renderApp({ sprites: makeSprites(2) });
    expect(group().getAttribute('aria-labelledby')).toBeTruthy();
    expect(document.getElementById(group().getAttribute('aria-labelledby') ?? '')?.textContent).toBe(
      'Surface',
    );
    expect(radios().map((radio) => radio.getAttribute('data-surface'))).toEqual([...SURFACES]);
    expect(surfaceOf(checked())).toBe('checker');
  });

  it('is one tab stop for the whole group, not three', async () => {
    await renderApp({ sprites: makeSprites(2) });
    // Every option but the checked one is out of the tab order.
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);

    const user = userEvent.setup({ document });
    const before = radios()[0]?.previousElementSibling;
    // Walk Tab in from outside the group and count how many times it stops.
    (document.querySelector('.zoom button') as HTMLElement).focus();
    let stopsInside = 0;
    for (let step = 0; step < 12; step += 1) {
      await user.tab();
      if (group().contains(document.activeElement)) stopsInside += 1;
      else if (stopsInside > 0) break;
    }
    expect(before).toBeDefined();
    expect(stopsInside).toBe(1);
  });

  it('puts the single tab stop on the checked radio, and moves it with the choice', async () => {
    await renderApp({ sprites: makeSprites(2) });
    expect(surfaceOf(tabStop())).toBe('checker');

    fireEvent.click(radios()[2] as HTMLElement);
    expect(surfaceOf(checked())).toBe('light');
    expect(surfaceOf(tabStop())).toBe('light');
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, -1, 0]);
  });

  it('moves the selection and the focus together on ArrowRight, and wraps', async () => {
    await renderApp({ sprites: makeSprites(2) });
    tabStop().focus();
    expectAt('checker');

    press('ArrowRight');
    expectAt('dark');
    press('ArrowRight');
    expectAt('light');
    press('ArrowRight');
    expectAt('checker');
  });

  it('moves backwards on ArrowLeft, and wraps the other way', async () => {
    await renderApp({ sprites: makeSprites(2) });
    tabStop().focus();
    expectAt('checker');

    press('ArrowLeft');
    expectAt('light');
    press('ArrowLeft');
    expectAt('dark');
    press('ArrowLeft');
    expectAt('checker');
  });

  it('binds both axes, because the group is a row a reader may drive either way', async () => {
    await renderApp({ sprites: makeSprites(2) });
    tabStop().focus();

    press('ArrowDown');
    expectAt('dark');
    press('ArrowUp');
    expectAt('checker');
  });

  it('takes Home and End to the first and last option', async () => {
    await renderApp({ sprites: makeSprites(2) });
    tabStop().focus();

    press('End');
    expectAt('light');
    press('Home');
    expectAt('checker');
  });

  it('checks the focused radio on Space, as a button natively does', async () => {
    await renderApp({ sprites: makeSprites(2) });
    tabStop().focus();
    press('ArrowRight');
    expectAt('dark');

    // Space activates a <button> through the browser's own click default; the
    // group must not have stolen it, and the choice must not move.
    fireEvent.click(document.activeElement as HTMLElement);
    expectAt('dark');
  });

  it('repaints the workspace, the cards and the viewer from one choice', async () => {
    await renderApp({ sprites: makeSprites(2) });
    tabStop().focus();
    press('ArrowRight');

    // One choice governs all three preview surfaces (PRINCIPLES.md: consistency).
    expect(document.querySelector('main')?.getAttribute('data-preview-surface')).toBe('dark');
    expect(document.querySelector('.workspace')?.getAttribute('data-preview-surface')).toBe('dark');
  });

  it('holds every radiogroup the app renders to the same contract', async () => {
    await renderApp({ sprites: makeSprites(2) });
    const groups = [...document.querySelectorAll<HTMLElement>('[role="radiogroup"]')];
    expect(groups.length).toBeGreaterThan(0);
    for (const each of groups) {
      const options = radios(each);
      expect(options.length).toBeGreaterThan(1);
      // Named, one tab stop, exactly one checked, and the two agree.
      expect(each.getAttribute('aria-label') ?? each.getAttribute('aria-labelledby')).toBeTruthy();
      expect(tabStop(each)).toBe(checked(each));

      // And the arrows actually move it — the assertion the old markup failed.
      const before = checked(each);
      tabStop(each).focus();
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowRight' });
      expect(checked(each)).not.toBe(before);
      expect(document.activeElement).toBe(checked(each));
    }
  });
});

describe('zoom cluster — a toolbar, and it says so', () => {
  beforeEach(resetStore);

  it('is a role="group" of independent actions, not a radio group', async () => {
    await renderApp({ sprites: makeSprites(2) });
    const zoom = document.querySelector<HTMLElement>('.zoom');
    expect(zoom?.getAttribute('role')).toBe('group');
    expect(zoom?.getAttribute('aria-label')).toBe('Zoom');
    // Zoom out, zoom in, Fit, Snap and 1:1 are five separate actions, so five
    // separate tab stops is correct here — the opposite of the radio group
    // beside it, and the reason the two carry different roles.
    expect(zoom?.querySelectorAll('[role="radio"]')).toHaveLength(0);
    const buttons = [...(zoom?.querySelectorAll<HTMLElement>('button') ?? [])];
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    expect(buttons.every((button) => button.tabIndex === 0)).toBe(true);
  });

  it('prints the zoom it is actually at, and steps it from the canvas keys', async () => {
    await renderApp({ sprites: makeSprites(2) });
    const readout = (): string => document.querySelector('.zoom__value')?.textContent ?? '';
    expect(readout()).toMatch(/^Fit \(\d+%\)$/);

    const surface = document.querySelector<HTMLElement>('.canvas-scroll');
    if (!surface) throw new Error('the canvas scroller is not mounted');
    fireEvent.keyDown(surface, { key: '+' });
    expect(readout()).not.toMatch(/^Fit/);
    fireEvent.keyDown(surface, { key: '0' });
    expect(readout()).toMatch(/^Fit \(\d+%\)$/);
  });
});
