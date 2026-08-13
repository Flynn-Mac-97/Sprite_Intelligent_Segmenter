/**
 * Workspace: the processed source image with the region overlay on top.
 *
 * The backing store is always the source resolution; *display* size is a
 * separate, explicit zoom, measured in CSS pixels and written onto the canvas.
 *
 * "Fit" is computed from the **scroll container's** box, not from the canvas.
 * The previous version asked the canvas how wide it was and divided by the
 * source width, which is 1 by construction — so Fit could never shrink a sheet
 * and the 4096² reference sheet showed only its top-left corner, with no zoom
 * level that revealed the whole thing. An operator who cannot see a
 * mis-detection cannot correct it, which is outcome 1.
 *
 * Zoom steps below 1 are integer *reciprocals* (1/16 … 1/2): with smoothing
 * off, only a whole-number sampling ratio keeps a pixel a pixel. Fit itself is
 * arbitrary — it is a survey view, and the moment a user edits anything they
 * are one keystroke from a whole-number zoom.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type WheelEvent,
} from 'react';
import type { SpriteData } from '../../core/contracts';
import type { CropContext } from '../dispatch';
import { Button } from '../primitives/Button';
import { PREVIEW_SURFACES, type PreviewSurface } from '../primitives/previewSurface';
import { toDrawable } from '../sprites';
import { RegionEditor } from './RegionEditor';

/** `'fit'` is measured; the rest are exact sampling ratios. */
type Zoom = 'fit' | number;

const ZOOM_STEPS: readonly number[] = [1 / 16, 1 / 8, 1 / 4, 1 / 2, 1, 2, 4, 8, 16];
const MIN_ZOOM = ZOOM_STEPS[0] ?? 1 / 16;
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 16;
/** Below this a grid line would cost more pixels than the pixel it separates. */
const GRID_MIN_ZOOM = 4;
/** Region numbers stay up from here — small enough to read, big enough to place. */
const TAG_ALL_ZOOM = 2;
/** Breathing room so a fitted sheet never triggers the scrollbar that shrinks it. */
const FIT_INSET = 4;

function labelFor(zoom: number): string {
  if (zoom >= 1) return `${Math.round(zoom)}×`;
  return `1/${Math.round(1 / zoom)}×`;
}

export interface WorkspacePanelProps {
  preview: CanvasImageSource | null;
  sourceWidth: number;
  sourceHeight: number;
  sprites: SpriteData[];
  focusedId: string | null;
  onFocus: (id: string | null) => void;
  crops: CropContext;
  surface: PreviewSurface;
  onSurfaceChange: (surface: PreviewSurface) => void;
  /** Options have changed since these pixels were produced. */
  stale?: boolean;
}

export function WorkspacePanel({
  preview,
  sourceWidth,
  sourceHeight,
  sprites,
  focusedId,
  onFocus,
  crops,
  surface,
  onSurfaceChange,
  stale = false,
}: WorkspacePanelProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const hoverRef = useRef(false);
  const anchorRef = useRef<{ sourceX: number; sourceY: number; clientX: number; clientY: number } | null>(
    null,
  );
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [fitScale, setFitScale] = useState(1);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);

  const scale = zoom === 'fit' ? fitScale : zoom;
  // Read inside the state updater below, where `fitScale` from this render
  // would be a stale closure.
  const fitScaleRef = useRef(fitScale);
  fitScaleRef.current = fitScale;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = Math.max(1, sourceWidth);
    canvas.height = Math.max(1, sourceHeight);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const drawable = preview ? toDrawable(preview as ImageBitmapSource) : null;
    if (drawable) ctx.drawImage(drawable, 0, 0, canvas.width, canvas.height);
  }, [preview, sourceWidth, sourceHeight]);

  // Fit follows the container, so it re-fits when the window resizes or the
  // panel changes shape. The inset keeps a fitted sheet a couple of pixels
  // short of the box: exactly filling it can round into a scrollbar, which
  // shrinks the box, which re-fits smaller — an oscillation with no fixed point.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth - FIT_INSET;
      const height = element.clientHeight - FIT_INSET;
      if (width <= 0 || height <= 0 || sourceWidth <= 0 || sourceHeight <= 0) return;
      const next = Math.min(width / sourceWidth, height / sourceHeight);
      setFitScale((current) => (Math.abs(current - next) < 0.0005 ? current : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [sourceWidth, sourceHeight]);

  // Space is the pan modifier, held rather than toggled — the convention every
  // pixel editor uses. It only arms while the pointer is over the canvas and
  // no region or button holds keyboard focus, because Space is also "mark for
  // merge" in the overlay and "activate" on any button.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !hoverRef.current) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        if (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(active.tagName)) return;
        if (active.getAttribute('role') === 'button') return;
        if (active.hasAttribute('data-region-id')) return;
      }
      event.preventDefault();
      setSpaceHeld(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpaceHeld(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  /**
   * Next step strictly above or below where we are now — Fit included, read as
   * its measured value so "zoom out" from a fitted 4096² sheet goes *out*
   * rather than jumping to 1:1, which was an 8× zoom in from a button labelled
   * with a minus sign.
   *
   * Functional update, so a fast double click or a wheel spin inside one frame
   * takes two steps instead of collapsing into one.
   */
  const stepZoom = useCallback((direction: 1 | -1) => {
    setZoom((zoomNow) => {
      const current = zoomNow === 'fit' ? fitScaleRef.current : zoomNow;
      const next =
        direction > 0
          ? ZOOM_STEPS.find((step) => step > current + 1e-6)
          : [...ZOOM_STEPS].reverse().find((step) => step < current - 1e-6);
      return next ?? zoomNow;
    });
  }, []);

  function onWheel(event: WheelEvent<HTMLDivElement>): void {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const canvas = canvasRef.current;
    if (canvas) {
      // Remember the source pixel under the cursor; the layout effect below
      // puts it back under the cursor once the new size is committed.
      const box = canvas.getBoundingClientRect();
      anchorRef.current = {
        sourceX: (event.clientX - box.left) / Math.max(0.0001, scale),
        sourceY: (event.clientY - box.top) / Math.max(0.0001, scale),
        clientX: event.clientX,
        clientY: event.clientY,
      };
    }
    stepZoom(event.deltaY < 0 ? 1 : -1);
  }

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const scroller = scrollRef.current;
    if (!anchor || !scroller) return;
    anchorRef.current = null;
    const box = scroller.getBoundingClientRect();
    scroller.scrollLeft = anchor.sourceX * scale - (anchor.clientX - box.left - scroller.clientLeft);
    scroller.scrollTop = anchor.sourceY * scale - (anchor.clientY - box.top - scroller.clientTop);
  }, [scale]);

  function onPointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (!spaceHeld && event.button !== 1) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    event.preventDefault();
    event.stopPropagation();
    scroller.setPointerCapture(event.pointerId);
    panRef.current = {
      x: event.clientX,
      y: event.clientY,
      left: scroller.scrollLeft,
      top: scroller.scrollTop,
    };
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
    const scroller = scrollRef.current;
    const pan = panRef.current;
    if (pan && scroller) {
      scroller.scrollLeft = pan.left - (event.clientX - pan.x);
      scroller.scrollTop = pan.top - (event.clientY - pan.y);
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const box = canvas.getBoundingClientRect();
    const factor = box.width / Math.max(1, sourceWidth);
    const x = Math.floor((event.clientX - box.left) / factor);
    const y = Math.floor((event.clientY - box.top) / factor);
    setCursor(x >= 0 && y >= 0 && x < sourceWidth && y < sourceHeight ? { x, y } : null);
  }

  function endPan(): void {
    panRef.current = null;
  }

  const displayWidth = Math.max(1, Math.round(sourceWidth * scale));
  const displayHeight = Math.max(1, Math.round(sourceHeight * scale));
  const gridStep = scale >= GRID_MIN_ZOOM ? scale : null;

  return (
    <section
      className="panel workspace"
      aria-labelledby="workspace-title"
      data-preview-surface={surface}
    >
      <div className="panel__head">
        <h2 className="panel__title" id="workspace-title">
          Preview
        </h2>
        {stale ? (
          <span className="stale-flag" role="status">
            Options changed — re-run to apply
          </span>
        ) : null}
        <span className="panel__meta">
          {sourceWidth} × {sourceHeight} px · {sprites.length} region
          {sprites.length === 1 ? '' : 's'}
          <span className="panel__readout">
            {cursor ? `x ${cursor.x}, y ${cursor.y}` : 'x —, y —'}
          </span>
        </span>
      </div>

      <div className="workspace__tools">
        <div className="zoom" role="group" aria-label="Zoom">
          <Button
            size="sm"
            onClick={() => stepZoom(-1)}
            disabledReason={scale <= MIN_ZOOM + 1e-6 ? `Already at ${labelFor(MIN_ZOOM)}` : undefined}
            aria-label="Zoom out"
            title="Zoom out (−, or Ctrl + scroll)"
          >
            −
          </Button>
          <span className="zoom__value" aria-live="polite">
            {zoom === 'fit' ? `Fit ${labelFor(fitScale)}` : labelFor(zoom)}
          </span>
          <Button
            size="sm"
            onClick={() => stepZoom(1)}
            disabledReason={scale >= MAX_ZOOM - 1e-6 ? `Already at ${labelFor(MAX_ZOOM)}` : undefined}
            aria-label="Zoom in"
            title="Zoom in (+, or Ctrl + scroll)"
          >
            +
          </Button>
          <Button
            size="sm"
            onClick={() => setZoom('fit')}
            pressed={zoom === 'fit'}
            title="Show the whole sheet (0)"
          >
            Fit
          </Button>
          <Button
            size="sm"
            onClick={() => setZoom(1)}
            pressed={zoom === 1}
            title="One source pixel per screen pixel"
          >
            1:1
          </Button>
        </div>

        <div className="surface-picker">
          <span className="surface-picker__label" id="surface-picker-label">
            Surface
          </span>
          <div
            className="surface-picker__options"
            role="radiogroup"
            aria-labelledby="surface-picker-label"
          >
            {PREVIEW_SURFACES.map((option) => (
              <button
                key={option.value}
                type="button"
                className="surface-picker__option"
                role="radio"
                aria-checked={surface === option.value}
                data-surface={option.value}
                onClick={() => onSurfaceChange(option.value)}
              >
                <span
                  className="surface-picker__swatch"
                  aria-hidden="true"
                  data-surface={option.value}
                />
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <RegionEditor
        sprites={sprites}
        sourceWidth={sourceWidth}
        sourceHeight={sourceHeight}
        focusedId={focusedId}
        onFocus={onFocus}
        crops={crops}
        labelAll={scale >= TAG_ALL_ZOOM}
        stale={stale}
        surfaceProps={{
          ref: scrollRef,
          ...(spaceHeld ? { 'data-panning': true } : {}),
          onWheel,
          onPointerDownCapture: onPointerDown,
          onPointerMove,
          onPointerUp: endPan,
          onPointerCancel: endPan,
          onPointerEnter: () => {
            hoverRef.current = true;
          },
          onPointerLeave: () => {
            hoverRef.current = false;
            setSpaceHeld(false);
            setCursor(null);
          },
          onKeyDown: (event) => {
            if (event.key === '+' || event.key === '=') {
              event.preventDefault();
              stepZoom(1);
            } else if (event.key === '-' || event.key === '_') {
              event.preventDefault();
              stepZoom(-1);
            } else if (event.key === '0') {
              event.preventDefault();
              setZoom('fit');
            }
          },
        }}
      >
        <canvas
          ref={canvasRef}
          className="workspace__canvas"
          style={{ inlineSize: `${displayWidth}px`, blockSize: `${displayHeight}px` }}
          aria-label="Processed source image"
          role="img"
        />
        {gridStep ? (
          <div
            className="pixel-grid"
            aria-hidden="true"
            style={{ backgroundSize: `${gridStep}px ${gridStep}px` }}
          />
        ) : null}
      </RegionEditor>
    </section>
  );
}
