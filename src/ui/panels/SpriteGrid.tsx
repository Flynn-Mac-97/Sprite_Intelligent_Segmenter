/**
 * Virtualized sprite grid.
 *
 * Rows are windowed with `@tanstack/react-virtual` so a 400-sprite sheet keeps
 * its scroll and keyboard response; only the visible rows plus a small overscan
 * are mounted. Column count follows the container width, so the arrow-key
 * mapping always matches what the eye sees (Norman: mapping).
 *
 * There are two scroll worlds, and the grid has to know which one it is in.
 * Wide and tall: the app is exactly one viewport, the grid is its own scroll
 * container, and rows are windowed against it. Narrow or short (`app.css`
 * media query): the app hands scrolling to the *page* — a panel-sized scroller
 * nested inside a scrolling page is a trap — and the grid is laid out at full
 * height with `overflow-y: visible`. It reads that computed value and windows
 * its rows against the page instead, so "hundreds of sprites keep the same
 * response" stays true in both postures rather than mounting every card the
 * moment the window narrows.
 *
 * Keyboard model: one roving tabindex over cards, grid semantics for AT.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useVirtualizer, useWindowVirtualizer } from '@tanstack/react-virtual';
import type { SpriteData } from '../../core/contracts';
import { dispatchDelete, dispatchSetActiveAlternative, dispatchToggleSelected } from '../dispatch';
import { activeAlternativeIndex, longestSpriteSide } from '../sprites';
import { SpriteCard } from './SpriteCard';

const CARD_MIN_WIDTH = 152;
const ROW_HEIGHT = 214;

export interface SpriteGridProps {
  sprites: SpriteData[];
  focusedId: string | null;
  onFocus: (id: string | null) => void;
  onOpen: (id: string) => void;
}

export function SpriteGrid({ sprites, focusedId, onFocus, onOpen }: SpriteGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const emptyRef = useRef<HTMLParagraphElement>(null);
  const wantFocusRef = useRef(false);
  const [columns, setColumns] = useState(1);
  const [populated, setPopulated] = useState(false);
  /** The page scrolls, not the grid — see the module comment. */
  const [pageFlow, setPageFlow] = useState(false);
  /** Distance from the top of the document to the runway, for page windowing. */
  const [scrollMargin, setScrollMargin] = useState(0);

  // Same reason as the region overlay: the import transition mounts the whole
  // workspace at once. The scroll container and its measured width commit
  // first, the cards on the next tick, so no single task carries both.
  useEffect(() => {
    const timer = window.setTimeout(() => setPopulated(true), 0);
    return () => window.clearTimeout(timer);
  }, []);

  // Column count, scroll world and page offset, all from the live layout. The
  // document is observed as well as the grid: the runway's offset moves when
  // anything above it changes height (an error notice, the options column
  // re-flowing) without the grid itself resizing.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      setColumns(Math.max(1, Math.floor(width / CARD_MIN_WIDTH)));
      const flows = getComputedStyle(element).overflowY === 'visible';
      setPageFlow(flows);
      const top = flows ? element.getBoundingClientRect().top + window.scrollY : 0;
      setScrollMargin((current) => (Math.abs(current - top) < 1 ? current : top));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(document.documentElement);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  const rowCount = Math.ceil(sprites.length / columns);
  // Both instances exist for the whole life of the grid because hooks cannot be
  // conditional; `enabled` keeps the one that is not in charge from observing
  // anything or measuring a row.
  const boxVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 3,
    enabled: !pageFlow,
  });
  const pageVirtualizer = useWindowVirtualizer({
    count: rowCount,
    estimateSize: () => ROW_HEIGHT,
    overscan: 3,
    scrollMargin,
    enabled: pageFlow,
  });
  const virtualizer = pageFlow ? pageVirtualizer : boxVirtualizer;
  // Item offsets are document-space in page mode; rows are positioned inside
  // the runway, so the runway's own offset comes back off every one of them.
  const rowOrigin = pageFlow ? scrollMargin : 0;

  // One thumbnail ratio for the whole sheet is derived from this
  // (`sprites.ts: sheetThumbnailScale`), so relative sprite size survives the
  // grid instead of being inverted card by card.
  const longestSide = useMemo(() => longestSpriteSide(sprites), [sprites]);

  const focusedIndex = sprites.findIndex((sprite) => sprite.id === focusedId);

  const moveTo = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(sprites.length - 1, nextIndex));
      const next = sprites[clamped];
      if (!next) return;
      wantFocusRef.current = true;
      virtualizer.scrollToIndex(Math.floor(clamped / columns), { align: 'auto' });
      onFocus(next.id);
    },
    [columns, onFocus, sprites, virtualizer],
  );

  // Focus follows the roving index; a freshly virtualized row may need the
  // next commit before its card exists, so this runs after every render until
  // the card is found.
  //
  // Delete is the case that makes this load-bearing rather than a convenience:
  // the card holding focus is unmounted in the same commit, so without a
  // deliberate move the browser drops focus on <body> and a keyboard operator
  // is ejected from the grid mid-task. When the sheet empties completely there
  // is no card left to take it, so the empty state takes it instead and the
  // user stays inside the panel that just changed.
  useLayoutEffect(() => {
    if (!wantFocusRef.current) return;
    if (focusedId) {
      const card = scrollRef.current?.querySelector<HTMLElement>(`[data-sprite-id="${focusedId}"]`);
      if (card) {
        card.focus();
        wantFocusRef.current = false;
      }
      return;
    }
    const fallback = scrollRef.current ?? emptyRef.current;
    if (fallback) {
      fallback.focus();
      wantFocusRef.current = false;
    }
  });

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const index = focusedIndex < 0 ? 0 : focusedIndex;
    const sprite = sprites[index];

    switch (event.key) {
      case 'ArrowRight':
        event.preventDefault();
        moveTo(index + 1);
        return;
      case 'ArrowLeft':
        event.preventDefault();
        moveTo(index - 1);
        return;
      case 'ArrowDown':
        event.preventDefault();
        moveTo(index + columns);
        return;
      case 'ArrowUp':
        event.preventDefault();
        moveTo(index - columns);
        return;
      case 'Home':
        event.preventDefault();
        moveTo(0);
        return;
      case 'End':
        event.preventDefault();
        moveTo(sprites.length - 1);
        return;
      case 'PageDown':
        event.preventDefault();
        moveTo(index + columns * 3);
        return;
      case 'PageUp':
        event.preventDefault();
        moveTo(index - columns * 3);
        return;
      case 'Enter':
        if (sprite) {
          event.preventDefault();
          onOpen(sprite.id);
        }
        return;
      case ' ':
      case 'Spacebar':
        if (sprite) {
          event.preventDefault();
          dispatchToggleSelected(sprite.id);
        }
        return;
      case 'Delete':
      case 'Backspace':
        if (sprite) {
          event.preventDefault();
          dispatchDelete(sprite.id);
          // The next sprite by index, the previous one when the deleted card
          // was last, the grid itself when it was the only one. `wantFocusRef`
          // is what makes the layout effect below carry DOM focus with it —
          // moving the roving tabindex alone leaves focus on the card React is
          // about to unmount.
          const fallback = sprites[index + 1] ?? sprites[index - 1] ?? null;
          wantFocusRef.current = true;
          onFocus(fallback ? fallback.id : null);
        }
        return;
      case 'F2':
        if (sprite) {
          event.preventDefault();
          scrollRef.current
            ?.querySelector<HTMLInputElement>(`[data-name-input="${sprite.id}"]`)
            ?.select();
        }
        return;
      case '[':
      case ']':
        if (sprite && sprite.alternatives.length > 1) {
          event.preventDefault();
          const delta = event.key === '[' ? -1 : 1;
          const count = sprite.alternatives.length;
          const next = sprite.alternatives[(activeAlternativeIndex(sprite) + delta + count) % count];
          if (next) dispatchSetActiveAlternative(sprite.id, next.id);
        }
        return;
      default:
    }
  }

  if (sprites.length === 0) {
    return (
      // Focusable so a delete that empties the sheet lands somewhere that
      // explains itself, rather than on <body>.
      <p className="grid-empty" ref={emptyRef} tabIndex={-1}>
        No sprites yet. Import a sheet, or lower <strong>Background tolerance</strong> and re-run
        detection.
      </p>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="sprite-grid"
      role="grid"
      aria-label="Detected sprites"
      aria-rowcount={rowCount}
      aria-colcount={columns}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="sprite-grid__runway" style={{ blockSize: `${virtualizer.getTotalSize()}px` }}>
        {(populated ? virtualizer.getVirtualItems() : []).map((row) => {
          const start = row.index * columns;
          const rowSprites = sprites.slice(start, start + columns);
          return (
            <div
              key={row.key}
              className="sprite-grid__row"
              role="row"
              aria-rowindex={row.index + 1}
              style={{
                transform: `translateY(${row.start - rowOrigin}px)`,
                blockSize: `${row.size}px`,
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              }}
            >
              {rowSprites.map((sprite, column) => (
                <SpriteCard
                  key={sprite.id}
                  sprite={sprite}
                  index={start + column}
                  colIndex={column + 1}
                  focused={sprite.id === focusedId || (!focusedId && start + column === 0)}
                  longestSide={longestSide}
                  onFocus={onFocus}
                  onOpen={onOpen}
                />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
