/**
 * One sprite in the grid.
 *
 * The card itself is the focusable grid cell (roving tabindex, driven by
 * `SpriteGrid`); the controls inside it are `tabIndex={-1}` so a keyboard user
 * walks sprites rather than wading through four controls per card. Every one
 * of those controls has a card-level key: Space selects, F2 renames,
 * `[`/`]` step alternatives, Enter opens the viewer, Delete removes.
 */
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SpriteData } from '../../core/contracts';
import { dispatchRename, dispatchSetActiveAlternative, dispatchToggleSelected } from '../dispatch';
import {
  activeAlternative,
  activeAlternativeIndex,
  paintAlternative,
  sheetThumbnailScale,
  thumbnailScale,
} from '../sprites';

/** Only the first frame, before the preview box has been measured. */
const THUMB_BOX_FALLBACK = 104;

export interface SpriteCardProps {
  sprite: SpriteData;
  index: number;
  colIndex: number;
  focused: boolean;
  /**
   * Longest side of any sprite on the sheet. Every card derives the *same*
   * thumbnail ratio from it, so a bigger sprite always draws bigger
   * (`sprites.ts: sheetThumbnailScale`).
   */
  longestSide: number;
  onFocus: (id: string) => void;
  onOpen: (id: string) => void;
}

function SpriteCardImpl({
  sprite,
  index,
  colIndex,
  focused,
  longestSide,
  onFocus,
  onOpen,
}: SpriteCardProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const [draftName, setDraftName] = useState<string | null>(null);
  const [box, setBox] = useState(THUMB_BOX_FALLBACK);

  // The card is a grid track, so its width follows the column count and the
  // panel width. Scaling thumbnails against a hard-coded 104 px wasted the
  // space a wide layout gives and overflowed a narrow one.
  //
  // `contentRect` and not `clientWidth`: the box the canvas may occupy is the
  // *content* box, and clientWidth includes the button's padding — a canvas
  // sized from it overflowed by 8 px and was silently rescaled by
  // `max-block-size: 100%`, which is exactly the fractional resample the
  // integer scaling exists to avoid. Floored, so a sub-pixel difference
  // between two grid tracks can never hand two cards different scales.
  useLayoutEffect(() => {
    const element = previewRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const rect = entry?.contentRect;
      if (!rect) return;
      const size = Math.floor(Math.min(rect.width, rect.height));
      if (size > 0) setBox((current) => (current === size ? current : size));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const alternative = activeAlternative(sprite);
  const altIndex = activeAlternativeIndex(sprite);
  const altCount = sprite.alternatives.length;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !alternative) return;
    // One ratio for the whole sheet, clamped so this card can never overflow
    // its own box (see `sheetThumbnailScale`).
    const scale = Math.min(
      sheetThumbnailScale(longestSide, box),
      thumbnailScale(alternative.width, alternative.height, box, box),
    );
    paintAlternative(canvas, alternative, scale);
  }, [alternative, box, longestSide]);

  function commitName(): void {
    if (draftName === null) return;
    const next = draftName.trim();
    if (next && next !== sprite.name) dispatchRename(sprite.id, next);
    setDraftName(null);
  }

  function stepAlternative(delta: number): void {
    if (altCount < 2) return;
    const next = sprite.alternatives[(altIndex + delta + altCount) % altCount];
    if (next) dispatchSetActiveAlternative(sprite.id, next.id);
  }

  return (
    <div
      className="sprite-card"
      role="gridcell"
      aria-colindex={colIndex}
      data-sprite-id={sprite.id}
      data-selected={sprite.selected || undefined}
      data-focused={focused || undefined}
      tabIndex={focused ? 0 : -1}
      aria-label={`${sprite.name}, ${alternative?.width ?? 0} by ${alternative?.height ?? 0} pixels, ${
        sprite.selected ? 'in export' : 'not in export'
      }, alternative ${altIndex + 1} of ${altCount}`}
      onFocus={() => onFocus(sprite.id)}
      onDoubleClick={() => onOpen(sprite.id)}
    >
      <span className="sprite-card__index" aria-hidden="true">
        {index + 1}
      </span>

      <input
        className="sprite-card__check"
        type="checkbox"
        tabIndex={-1}
        checked={sprite.selected}
        aria-label={`Include ${sprite.name} in the export`}
        onChange={() => dispatchToggleSelected(sprite.id)}
        onClick={(event) => event.stopPropagation()}
      />

      <button
        ref={previewRef}
        type="button"
        className="sprite-card__preview preview-surface"
        tabIndex={-1}
        aria-label={`Open ${sprite.name} in the viewer`}
        onClick={() => onOpen(sprite.id)}
      >
        <canvas ref={canvasRef} className="sprite-card__canvas" />
      </button>

      <input
        className="sprite-card__name"
        type="text"
        tabIndex={-1}
        data-name-input={sprite.id}
        value={draftName ?? sprite.name}
        aria-label={`Name for sprite ${index + 1}`}
        onChange={(event) => setDraftName(event.currentTarget.value)}
        onBlur={commitName}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') {
            event.preventDefault();
            commitName();
            (event.currentTarget.closest('[data-sprite-id]') as HTMLElement | null)?.focus();
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            setDraftName(null);
            (event.currentTarget.closest('[data-sprite-id]') as HTMLElement | null)?.focus();
          }
        }}
      />

      <span className="sprite-card__dims">
        {alternative?.width ?? 0} × {alternative?.height ?? 0}
      </span>

      <div className="sprite-card__alts">
        <button
          type="button"
          className="stepper__btn"
          tabIndex={-1}
          aria-label="Previous alternative"
          aria-disabled={altCount < 2 || undefined}
          title={altCount < 2 ? 'This sprite has one alternative' : 'Shortcut: ['}
          onClick={() => stepAlternative(-1)}
        >
          ‹
        </button>
        <span className="stepper__value">
          {altIndex + 1}/{altCount}
        </span>
        <button
          type="button"
          className="stepper__btn"
          tabIndex={-1}
          aria-label="Next alternative"
          aria-disabled={altCount < 2 || undefined}
          title={altCount < 2 ? 'This sprite has one alternative' : 'Shortcut: ]'}
          onClick={() => stepAlternative(1)}
        >
          ›
        </button>
      </div>
    </div>
  );
}

export const SpriteCard = memo(SpriteCardImpl);
