/**
 * Region editing surface: an overlay on the workspace canvas for adding,
 * moving, resizing, splitting and merging detected regions.
 *
 * TARGET.md outcome 2 fails if any step needs a mouse, so every gesture has a
 * key: arrows walk regions by position, Enter enters edit mode where arrows
 * nudge and Shift+arrows resize, Space marks a region for merge, and the
 * toolbar above the canvas carries the same actions with their shortcut
 * printed on them.
 *
 * Geometry is computed by `core/model/regionOps` — the overlay only turns
 * pointers and keys into (handle, dx, dy) and lets the model decide the rest.
 * Regions are positioned in percentages of the source image, so the overlay
 * stays registered with the canvas at any display size.
 */
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import type { Rect, SpriteData } from '../../core/contracts';
import {
  RESIZE_HANDLES,
  clampRect,
  resizeByHandle,
  type ResizeHandle,
  type SplitAxis,
} from '../../core/model/regionOps';
import { MIN_REGION_SIZE } from '../../state/commands';
import {
  type CropContext,
  dispatchAddRegion,
  dispatchDelete,
  dispatchMergeRegions,
  dispatchMoveRegion,
  dispatchResizeRegion,
  dispatchSplitRegion,
} from '../dispatch';
import { Button } from '../primitives/Button';

type Drag =
  | { kind: 'create'; anchorX: number; anchorY: number; rect: Rect }
  | { kind: 'move'; id: string; grabX: number; grabY: number; start: Rect; rect: Rect }
  | {
      kind: 'resize';
      id: string;
      handle: ResizeHandle;
      startX: number;
      startY: number;
      start: Rect;
      rect: Rect;
    };

export interface RegionEditorProps {
  sprites: SpriteData[];
  sourceWidth: number;
  sourceHeight: number;
  focusedId: string | null;
  onFocus: (id: string | null) => void;
  /** Sheets and background a re-crop is taken from. */
  crops: CropContext;
  /** Show every region's number, not just the ones near the focus. */
  labelAll?: boolean;
  /** The pixels underneath are from older options than the ones now set. */
  stale?: boolean;
  /**
   * Zoomed in far enough that a 16 px checker cell can swallow a whole source
   * pixel; halve the cell so a single transparent pixel still reads as one.
   */
  fineChecker?: boolean;
  /**
   * Props for the scroll container around the canvas. The panel owns zoom and
   * pan, but the container has to be rendered here so the region toolbar stays
   * outside it — a toolbar inside the scroller slides away with the artwork.
   */
  surfaceProps: ComponentProps<'div'>;
  /** The workspace canvas the overlay registers against. */
  children: ReactNode;
}

export function RegionEditor({
  sprites,
  sourceWidth,
  sourceHeight,
  focusedId,
  onFocus,
  crops,
  labelAll = false,
  stale = false,
  fineChecker = false,
  surfaceProps,
  children,
}: RegionEditorProps) {
  const layerRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [marked, setMarked] = useState<readonly string[]>([]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [populated, setPopulated] = useState(false);

  // Importing a sheet mounts this panel, the grid and every region in one
  // commit — measured at ~72 ms on the reference machine, over outcome 2's
  // 50 ms budget. The canvas and the toolbar paint first and the regions
  // follow on the next tick, which splits that commit without costing anything
  // afterwards: later edits re-render an already-populated overlay.
  useEffect(() => {
    const timer = window.setTimeout(() => setPopulated(true), 0);
    return () => window.clearTimeout(timer);
  }, []);

  // Split, merge, delete and undo all move `focusedSpriteId` themselves, and
  // they unmount the region that had the focus ring — which drops focus to
  // <body> and would strand a keyboard user mid-edit. `heldFocus` is set by the
  // interactions that can cause it (a key or a pointer inside the overlay), not
  // by focus events: React unmounts the node before any blur we could observe.
  // Restoring is then gated on focus having actually been dropped to <body>, so
  // a deliberate Tab out is never undone.
  const heldFocus = useRef(false);
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer || !focusedId) return;
    const active = document.activeElement;
    const inside = layer.contains(active);
    const dropped = !inside && heldFocus.current && (active === null || active === document.body);
    if (!inside && !dropped) return;
    const button = layer.querySelector<HTMLElement>(`[data-region-id="${focusedId}"]`);
    if (button && button !== active) button.focus();
  }, [focusedId, populated, sprites]);

  const bounds: Rect = { x: 0, y: 0, width: sourceWidth, height: sourceHeight };
  const focused = sprites.find((sprite) => sprite.id === focusedId) ?? null;
  const markedExisting = marked.filter((id) => sprites.some((sprite) => sprite.id === id));

  // ── Geometry ────────────────────────────────────────────────────────────

  function toSource(event: PointerEvent<HTMLElement>): { x: number; y: number } {
    const layer = layerRef.current;
    if (!layer) return { x: 0, y: 0 };
    const box = layer.getBoundingClientRect();
    return {
      x: Math.round(((event.clientX - box.left) / Math.max(1, box.width)) * sourceWidth),
      y: Math.round(((event.clientY - box.top) / Math.max(1, box.height)) * sourceHeight),
    };
  }

  function focusRegion(id: string | null): void {
    heldFocus.current = true;
    onFocus(id);
    if (!id) return;
    // Every region button is mounted, so it can be focused in the same tick.
    layerRef.current?.querySelector<HTMLElement>(`[data-region-id="${id}"]`)?.focus();
  }

  // ── Actions (shared by pointer, keys and toolbar) ────────────────────────

  function addRegionAtCentre(): void {
    const size = Math.max(
      MIN_REGION_SIZE,
      Math.min(64, Math.round(Math.min(sourceWidth, sourceHeight) / 6)),
    );
    dispatchAddRegion(
      clampRect(
        {
          x: Math.round(sourceWidth / 2 - size / 2),
          y: Math.round(sourceHeight / 2 - size / 2),
          width: size,
          height: size,
        },
        bounds,
      ),
      crops,
    );
  }

  function splitFocused(axis: SplitAxis): void {
    if (!focused) return;
    const region = focused.region;
    const at =
      axis === 'vertical'
        ? Math.round(region.x + region.width / 2)
        : Math.round(region.y + region.height / 2);
    dispatchSplitRegion(focused.id, axis, at, crops);
  }

  function mergeMarked(): void {
    if (markedExisting.length < 2) return;
    dispatchMergeRegions(markedExisting, crops);
    setMarked([]);
  }

  function toggleMark(id: string): void {
    setMarked((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  }

  // ── Keyboard ────────────────────────────────────────────────────────────

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    heldFocus.current = layerRef.current?.contains(document.activeElement) ?? false;
    const step = event.ctrlKey || event.metaKey ? 10 : 1;
    // Ctrl/Cmd belongs to the browser and to undo/redo. Only the arrow keys
    // read it (as a ×10 modifier); a bare letter must never fire when it is
    // held, or Ctrl+S would split a region while suppressing Save.
    const plainKey = !event.ctrlKey && !event.metaKey && !event.altKey;
    const arrow =
      event.key === 'ArrowLeft'
        ? 'left'
        : event.key === 'ArrowRight'
          ? 'right'
          : event.key === 'ArrowUp'
            ? 'up'
            : event.key === 'ArrowDown'
              ? 'down'
              : null;

    if (arrow) {
      event.preventDefault();
      if (!editing || !focused) {
        focusRegion(nearestInDirection(sprites, focusedId, arrow));
        return;
      }
      if (event.shiftKey) {
        // The east and south edges move, so the top-left corner stays put.
        if (arrow === 'left') dispatchResizeRegion(focused.id, 'e', -step, 0, crops);
        if (arrow === 'right') dispatchResizeRegion(focused.id, 'e', step, 0, crops);
        if (arrow === 'up') dispatchResizeRegion(focused.id, 's', 0, -step, crops);
        if (arrow === 'down') dispatchResizeRegion(focused.id, 's', 0, step, crops);
        return;
      }
      if (arrow === 'left') dispatchMoveRegion(focused.id, -step, 0, crops);
      if (arrow === 'right') dispatchMoveRegion(focused.id, step, 0, crops);
      if (arrow === 'up') dispatchMoveRegion(focused.id, 0, -step, crops);
      if (arrow === 'down') dispatchMoveRegion(focused.id, 0, step, crops);
      return;
    }

    switch (event.key) {
      case 'Enter':
        event.preventDefault();
        if (focused) setEditing((value) => !value);
        return;
      case 'Escape':
        if (editing) {
          event.preventDefault();
          setEditing(false);
        } else if (markedExisting.length > 0) {
          event.preventDefault();
          setMarked([]);
        }
        return;
      case ' ':
      case 'Spacebar':
        if (!plainKey) return;
        event.preventDefault();
        if (focused) toggleMark(focused.id);
        return;
      case 'Delete':
      case 'Backspace':
        event.preventDefault();
        if (focused) {
          dispatchDelete(focused.id);
          setEditing(false);
          onFocus(null);
        }
        return;
      case 'a':
      case 'A':
        if (!plainKey) return;
        event.preventDefault();
        addRegionAtCentre();
        return;
      case 's':
        if (!plainKey) return;
        event.preventDefault();
        splitFocused('vertical');
        return;
      case 'S':
        if (!plainKey) return;
        event.preventDefault();
        splitFocused('horizontal');
        return;
      case 'm':
      case 'M':
        if (!plainKey) return;
        event.preventDefault();
        mergeMarked();
        return;
      default:
    }
  }

  // ── Pointer ─────────────────────────────────────────────────────────────

  function onLayerPointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    const point = toSource(event);
    event.currentTarget.setPointerCapture(event.pointerId);
    setEditing(false);
    setDrag({
      kind: 'create',
      anchorX: point.x,
      anchorY: point.y,
      rect: { x: point.x, y: point.y, width: 0, height: 0 },
    });
  }

  function onRegionPointerDown(event: PointerEvent<HTMLButtonElement>, sprite: SpriteData): void {
    if (event.button !== 0) return;
    const point = toSource(event);
    focusRegion(sprite.id);
    layerRef.current?.setPointerCapture(event.pointerId);
    setDrag({
      kind: 'move',
      id: sprite.id,
      grabX: point.x - sprite.region.x,
      grabY: point.y - sprite.region.y,
      start: { ...sprite.region },
      rect: { ...sprite.region },
    });
  }

  function onHandlePointerDown(
    event: PointerEvent<HTMLSpanElement>,
    sprite: SpriteData,
    handle: ResizeHandle,
  ): void {
    if (event.button !== 0) return;
    event.stopPropagation();
    const point = toSource(event);
    focusRegion(sprite.id);
    layerRef.current?.setPointerCapture(event.pointerId);
    setDrag({
      kind: 'resize',
      id: sprite.id,
      handle,
      startX: point.x,
      startY: point.y,
      start: { ...sprite.region },
      rect: { ...sprite.region },
    });
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
    if (!drag) return;
    const point = toSource(event);
    if (drag.kind === 'create') {
      setDrag({
        ...drag,
        rect: clampRect(
          {
            x: Math.min(drag.anchorX, point.x),
            y: Math.min(drag.anchorY, point.y),
            width: Math.abs(point.x - drag.anchorX),
            height: Math.abs(point.y - drag.anchorY),
          },
          bounds,
        ),
      });
      return;
    }
    if (drag.kind === 'move') {
      setDrag({
        ...drag,
        rect: clampRect(
          { ...drag.start, x: point.x - drag.grabX, y: point.y - drag.grabY },
          bounds,
        ),
      });
      return;
    }
    setDrag({
      ...drag,
      rect: resizeByHandle(
        drag.start,
        drag.handle,
        point.x - drag.startX,
        point.y - drag.startY,
        bounds,
        MIN_REGION_SIZE,
      ),
    });
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>): void {
    if (!drag) return;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag.kind === 'create') {
      if (drag.rect.width >= MIN_REGION_SIZE && drag.rect.height >= MIN_REGION_SIZE) {
        dispatchAddRegion(drag.rect, crops);
      }
    } else if (drag.kind === 'move') {
      dispatchMoveRegion(drag.id, drag.rect.x - drag.start.x, drag.rect.y - drag.start.y, crops);
    } else {
      dispatchResizeRegion(
        drag.id,
        drag.handle,
        toSource(event).x - drag.startX,
        toSource(event).y - drag.startY,
        crops,
      );
    }
    setDrag(null);
  }

  // ── Render ──────────────────────────────────────────────────────────────

  function styleFor(rect: Rect) {
    return {
      insetInlineStart: `${(rect.x / Math.max(1, sourceWidth)) * 100}%`,
      insetBlockStart: `${(rect.y / Math.max(1, sourceHeight)) * 100}%`,
      inlineSize: `${(rect.width / Math.max(1, sourceWidth)) * 100}%`,
      blockSize: `${(rect.height / Math.max(1, sourceHeight)) * 100}%`,
    };
  }

  // Which regions carry a visible number. Every one of them above 2× zoom;
  // otherwise the focused region and the four it can be reached from with an
  // arrow key, so the overlay always says where you are and where you are
  // going. Hover-only numbering meant 48 anonymous rectangles beside a grid of
  // named cards — the map lost its labels.
  const labelled = new Set<string>();
  if (!labelAll && focusedId) {
    labelled.add(focusedId);
    for (const direction of ['left', 'right', 'up', 'down'] as const) {
      const neighbour = nearestInDirection(sprites, focusedId, direction);
      if (neighbour) labelled.add(neighbour);
    }
  }

  return (
    <>
      <div className="region-toolbar" role="toolbar" aria-label="Region actions">
        <Button size="sm" onClick={addRegionAtCentre} title="Shortcut: A">
          + Add region <span className="btn__hint">A</span>
        </Button>
        <Button
          size="sm"
          onClick={() => splitFocused('vertical')}
          disabledReason={focused ? undefined : 'Select a region first'}
          title="Shortcut: S"
        >
          ⇹ Split vertical <span className="btn__hint">S</span>
        </Button>
        <Button
          size="sm"
          onClick={() => splitFocused('horizontal')}
          disabledReason={focused ? undefined : 'Select a region first'}
          title="Shortcut: Shift + S"
        >
          ⇵ Split horizontal <span className="btn__hint">⇧S</span>
        </Button>
        <Button
          size="sm"
          onClick={mergeMarked}
          disabledReason={
            markedExisting.length >= 2 ? undefined : 'Mark two or more regions with Space to merge'
          }
          title="Shortcut: M"
        >
          ⊕ Merge marked <span className="btn__hint">{markedExisting.length} marked</span>
        </Button>
        <Button
          size="sm"
          variant="danger"
          onClick={() => {
            if (focused) {
              dispatchDelete(focused.id);
              onFocus(null);
            }
          }}
          disabledReason={focused ? undefined : 'Select a region first'}
          title="Shortcut: Delete"
        >
          ✕ Delete <span className="btn__hint">Del</span>
        </Button>
        <span className="region-toolbar__mode" data-editing={editing || undefined}>
          {editing
            ? 'Editing — arrows nudge, ⇧arrows resize, Enter confirms'
            : 'Browsing — arrows walk regions, Enter edits'}
        </span>
      </div>

      {/*
        `canvas-frame` shrink-wraps the canvas and is the positioning context
        for the overlay, so `inset: 0` on the layer *is* the canvas box on both
        axes, at any zoom. The scroll container stays outside it (owned by
        `WorkspacePanel`): an absolutely positioned layer inside a scroller
        contributes to the scroll area, and a JS-measured layer then oscillates
        — layer size changes the scrollbar, the scrollbar changes the canvas
        size, and ResizeObserver drops the last notification.
      */}
      <div
        {...surfaceProps}
        className={['canvas-scroll', surfaceProps.className].filter(Boolean).join(' ')}
      >
        <div
          className="canvas-frame preview-surface"
          data-stale={stale || undefined}
          data-fine-checker={fineChecker || undefined}
        >
          {children}
          <div
            ref={layerRef}
            className="region-layer"
            role="group"
            aria-label="Sprite regions"
            data-editing={editing || undefined}
            onKeyDown={onKeyDown}
            onPointerDown={onLayerPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            {(populated ? sprites : []).map((sprite, index) => {
              const isFocused = sprite.id === focusedId;
              const live =
                drag && drag.kind !== 'create' && drag.id === sprite.id ? drag.rect : sprite.region;
              const isMarked = markedExisting.includes(sprite.id);
              return (
                <div
                  key={sprite.id}
                  className="region"
                  style={styleFor(live)}
                  data-focused={isFocused || undefined}
                  data-marked={isMarked || undefined}
                  data-editing={(isFocused && editing) || undefined}
                  data-labelled={labelAll || labelled.has(sprite.id) || undefined}
                >
                  <button
                    type="button"
                    className="region__hit"
                    data-region-id={sprite.id}
                    tabIndex={isFocused || (!focusedId && index === 0) ? 0 : -1}
                    aria-label={`Region ${index + 1}: ${sprite.name}, ${sprite.region.width} by ${sprite.region.height} pixels at ${sprite.region.x}, ${sprite.region.y}${isMarked ? ', marked for merge' : ''}`}
                    aria-pressed={isFocused && editing}
                    onFocus={() => onFocus(sprite.id)}
                    onPointerDown={(event) => onRegionPointerDown(event, sprite)}
                  />
                  <span className="region__tag" aria-hidden="true">
                    {index + 1}
                  </span>
                  {isFocused
                    ? RESIZE_HANDLES.map((handle) => (
                        <span
                          key={handle}
                          className="region__handle"
                          data-handle={handle}
                          aria-hidden="true"
                          onPointerDown={(event) => onHandlePointerDown(event, sprite, handle)}
                        />
                      ))
                    : null}
                </div>
              );
            })}

            {drag?.kind === 'create' ? (
              <div className="region region--draft" style={styleFor(drag.rect)} aria-hidden="true" />
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * Spatial arrow mapping: the region a user points at is the region they get
 * (Norman: mapping). Straight-ahead candidates beat diagonal ones.
 */
function nearestInDirection(
  sprites: SpriteData[],
  fromId: string | null,
  direction: 'left' | 'right' | 'up' | 'down',
): string | null {
  const first = sprites[0];
  if (!first) return null;
  const current = sprites.find((sprite) => sprite.id === fromId);
  if (!current) return first.id;

  const fromX = current.region.x + current.region.width / 2;
  const fromY = current.region.y + current.region.height / 2;
  let bestId: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const sprite of sprites) {
    if (sprite.id === current.id) continue;
    const dx = sprite.region.x + sprite.region.width / 2 - fromX;
    const dy = sprite.region.y + sprite.region.height / 2 - fromY;
    const forward =
      direction === 'left' ? -dx : direction === 'right' ? dx : direction === 'up' ? -dy : dy;
    if (forward <= 0) continue;
    const lateral = direction === 'left' || direction === 'right' ? Math.abs(dy) : Math.abs(dx);
    const score = forward + lateral * 2;
    if (score < bestScore) {
      bestScore = score;
      bestId = sprite.id;
    }
  }

  return bestId ?? current.id;
}
