/**
 * jsdom padding for the DOM suite.
 *
 * Everything here replaces a browser capability jsdom does not implement. Each
 * stub is deliberately dumb — none of them contain app logic, and none of them
 * stand in for something a test asserts on:
 *
 *  - focus, tab order, `activeElement`, key dispatch and `aria-*` are *real*
 *    jsdom, which is why the APG dialog contract can be tested here at all;
 *  - layout, painting and `ImageBitmap` are faked, which is why crop pixels and
 *    preview rasterisation are NOT claimed by this suite (see budgets.test.ts).
 */
import { cleanup } from '@testing-library/react';
import { webcrypto } from 'node:crypto';
import { afterEach } from 'vitest';

/**
 * Every element reports one square box. jsdom has no layout engine, so without
 * this `clientWidth` is 0 everywhere and the sprite grid derives a single
 * column — which would quietly turn the "↓ moves one visual row" claim into
 * "↓ moves one sprite" and make the test prove nothing. Tests read the real
 * column count back off `aria-colcount` rather than assuming this number.
 */
const ELEMENT_BOX_PX = 640;

for (const property of ['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight'] as const) {
  Object.defineProperty(HTMLElement.prototype, property, {
    configurable: true,
    get: () => ELEMENT_BOX_PX,
  });
}

/** Used by the grid, the viewer and the workspace to follow their container. */
class StubResizeObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = StubResizeObserver;

/** react-aria probes reduced-motion and pointer-coarse on every overlay. */
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

/** Virtualized scrolling and focus restore both reach for these. */
Element.prototype.scrollTo = function scrollTo(): void {};
Element.prototype.scrollIntoView = function scrollIntoView(): void {};

/**
 * jsdom has no 2D context. `paintAlternative`, the workspace canvas and the
 * viewer canvas all handle a null context by drawing nothing, so this makes the
 * suite quiet and deterministic — and it is why "the preview shows the right
 * pixels" is explicitly not a claim of these tests.
 */
HTMLCanvasElement.prototype.getContext = function getContext(): null {
  return null;
};

/** The import path calls this on the decoded file; the size is all it reads. */
globalThis.createImageBitmap = (async (): Promise<ImageBitmap> =>
  ({
    width: 256,
    height: 256,
    close: () => {},
  }) as ImageBitmap) as typeof createImageBitmap;

/**
 * jsdom ships `FileReader` but not `Blob.prototype.arrayBuffer`, and the import
 * path reads the dropped file's bytes before hashing them.
 */
if (typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('unreadable blob'));
      reader.readAsArrayBuffer(this);
    });
  };
}

/** `sha256Hex` needs SubtleCrypto for the manifest source hash. */
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: webcrypto as unknown as Crypto,
  });
}

/**
 * Timers a test leaves behind are cancelled with its tree.
 *
 * `ResultsPanel.closeViewer` re-asserts the trigger for 250 ms after the dialog
 * closes, and it finds the card with a document-wide `querySelector`. Without
 * this, a restore scheduled by one test fires during the next one and focuses
 * *that* tree's card — a green suite built on cross-test focus theft. Tracking
 * and clearing is deterministic; sleeping out the window is not.
 */
const pendingTimers = new Set<number>();
const nativeSetTimeout = window.setTimeout.bind(window);

window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
  const id = nativeSetTimeout(handler, timeout, ...args);
  pendingTimers.add(id);
  return id;
}) as typeof window.setTimeout;

// Vitest runs without globals, so React Testing Library's own auto-cleanup
// never registers. Unmount explicitly, or a leaked tree keeps answering
// `document.querySelector` in the next test.
afterEach(() => {
  cleanup();
  for (const id of pendingTimers) window.clearTimeout(id);
  pendingTimers.clear();
});
