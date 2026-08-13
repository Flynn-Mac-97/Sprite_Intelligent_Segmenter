/**
 * Results: the sprite toolbar, the virtualized grid, and the modal viewer the
 * grid opens. Bulk actions sit directly above the things they act on, and each
 * one states what it will affect ("Export 12 selected") rather than acting
 * silently on a hidden selection.
 */
import { useRef, useState } from 'react';
import type { ProcessingOptions, SpriteData } from '../../core/contracts';
import { dispatchNamePrefix, dispatchSelectAll, dispatchSelectNone } from '../dispatch';
import { Button } from '../primitives/Button';
import { SpriteGrid } from './SpriteGrid';
import { SpriteViewer } from './SpriteViewer';

export interface ResultsPanelProps {
  sprites: SpriteData[];
  options: ProcessingOptions;
  focusedId: string | null;
  onFocus: (id: string | null) => void;
  onExport: () => void;
  exportDisabledReason?: string | undefined;
}

export function ResultsPanel({
  sprites,
  options,
  focusedId,
  onFocus,
  onExport,
  exportDisabledReason,
}: ResultsPanelProps) {
  const [prefix, setPrefix] = useState('');
  const [viewerId, setViewerId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const selected = sprites.filter((sprite) => sprite.selected);
  const viewerSprite = sprites.find((sprite) => sprite.id === viewerId) ?? null;

  /**
   * APG dialog contract: focus returns to the control that opened the dialog.
   * `react-aria`'s focus scope restores on unmount, but the trigger here is a
   * virtualized grid cell that can be recycled while the dialog is up, so the
   * card id is the reliable anchor — we re-find it and focus it ourselves.
   */
  function openViewer(spriteId: string): void {
    triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setViewerId(spriteId);
  }

  function closeViewer(): void {
    const opener = triggerRef.current;
    const spriteId = viewerId;
    setViewerId(null);

    // react-aria's own focus-scope restore runs shortly after unmount and,
    // under StrictMode's double mount, can drop focus on <body>. Rather than
    // race it once, re-assert the card over a short window — but only while
    // focus is actually lost, so a user who Tabs away immediately keeps their
    // place. Timers rather than animation frames, so this still holds in a tab
    // that is not painting.
    const card = () =>
      (spriteId ? document.querySelector<HTMLElement>(`[data-sprite-id="${spriteId}"]`) : null) ??
      opener;
    for (const delay of [0, 16, 48, 120, 250]) {
      window.setTimeout(() => {
        const active = document.activeElement;
        const lost = active === null || active === document.body;
        const target = card();
        if (lost && target) target.focus();
      }, delay);
    }
  }

  return (
    <section className="panel results" aria-labelledby="results-title">
      <div className="panel__head">
        <h2 className="panel__title" id="results-title">
          Sprites
        </h2>
        <span className="badge">{sprites.length}</span>
        <span className="panel__meta">{selected.length} selected for export</span>
      </div>

      <div className="results__toolbar">
        <div className="results__group">
          <Button
            size="sm"
            onClick={dispatchSelectAll}
            disabledReason={sprites.length === 0 ? 'No sprites yet' : undefined}
          >
            Select all
          </Button>
          <Button
            size="sm"
            onClick={dispatchSelectNone}
            disabledReason={selected.length === 0 ? 'Nothing is selected' : undefined}
          >
            Select none
          </Button>
        </div>

        <div className="results__group">
          <label className="field__label" htmlFor="name-prefix">
            Name prefix
          </label>
          <input
            id="name-prefix"
            className="field__text field__text--inline"
            type="text"
            maxLength={40}
            placeholder="hero_walk"
            value={prefix}
            onChange={(event) => setPrefix(event.currentTarget.value)}
          />
          <Button
            size="sm"
            onClick={() => dispatchNamePrefix(prefix.trim())}
            disabledReason={
              !prefix.trim()
                ? 'Type a prefix first'
                : selected.length === 0
                  ? 'Select the sprites to rename'
                  : undefined
            }
          >
            Apply to {selected.length} selected
          </Button>
        </div>

        <Button
          variant="primary"
          onClick={onExport}
          disabledReason={
            exportDisabledReason ?? (selected.length === 0 ? 'Select at least one sprite' : undefined)
          }
          title="Download a ZIP of the selected sprites plus the JSON manifest"
        >
          ⬇ Export {selected.length} selected
        </Button>
      </div>

      <SpriteGrid sprites={sprites} focusedId={focusedId} onFocus={onFocus} onOpen={openViewer} />

      <SpriteViewer
        sprite={viewerSprite}
        isOpen={viewerSprite !== null}
        onOpenChange={(open) => {
          if (!open) closeViewer();
        }}
        exportScale={options.exportScale}
      />
    </section>
  );
}
