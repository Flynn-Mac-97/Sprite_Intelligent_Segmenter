/**
 * Virtualized sprite grid.
 *
 * Rows are windowed with `@tanstack/react-virtual` so a 400-sprite sheet keeps
 * its scroll and keyboard response; only the visible rows plus a small overscan
 * are mounted. Column count follows the container width, so the arrow-key
 * mapping always matches what the eye sees (Norman: mapping).
 *
 * Keyboard model: one roving tabindex over cards, grid semantics for AT.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { SpriteData } from '../../core/contracts';
import { dispatchDelete, dispatchSetActiveAlternative, dispatchToggleSelected } from '../dispatch';
import { activeAlternativeIndex } from '../sprites';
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

  // Same reason as the region overlay: the import transition mounts the whole
  // workspace at once. The scroll container and its measured width commit
  // first, the cards on the next tick, so no single task carries both.
  useEffect(() => {
    const timer = window.setTimeout(() => setPopulated(true), 0);
    return () => window.clearTimeout(timer);
  }, []);

  // Column count from the live container width.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      setColumns(Math.max(1, Math.floor(width / CARD_MIN_WIDTH)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const rowCount = Math.ceil(sprites.length / columns);
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 3,
  });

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
                transform: `translateY(${row.start}px)`,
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
