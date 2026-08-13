/**
 * One sprite in the grid.
 *
 * The card itself is the focusable grid cell (roving tabindex, driven by
 * `SpriteGrid`); the controls inside it are `tabIndex={-1}` so a keyboard user
 * walks sprites rather than wading through four controls per card. Every one
 * of those controls has a card-level key: Space selects, F2 renames,
 * `[`/`]` step alternatives, Enter opens the viewer, Delete removes.
 */
import { memo, useEffect, useRef, useState } from 'react';
import type { SpriteData } from '../../core/contracts';
import { dispatchRename, dispatchSetActiveAlternative, dispatchToggleSelected } from '../dispatch';
import { activeAlternative, activeAlternativeIndex, paintAlternative, thumbnailScale } from '../sprites';

const THUMB_BOX = 104;

export interface SpriteCardProps {
  sprite: SpriteData;
  index: number;
  colIndex: number;
  focused: boolean;
  onFocus: (id: string) => void;
  onOpen: (id: string) => void;
}

function SpriteCardImpl({ sprite, index, colIndex, focused, onFocus, onOpen }: SpriteCardProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [draftName, setDraftName] = useState<string | null>(null);

  const alternative = activeAlternative(sprite);
  const altIndex = activeAlternativeIndex(sprite);
  const altCount = sprite.alternatives.length;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !alternative) return;
    const scale = thumbnailScale(alternative.width, alternative.height, THUMB_BOX, THUMB_BOX);
    paintAlternative(canvas, alternative, scale);
  }, [alternative]);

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
