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
 * arbitrary, and the readout says so: Fit prints a percentage, `1/N ×` is
 * reserved for exact reciprocals, and *Snap* turns the survey view into the
 * largest exact ratio that still shows the whole sheet. See `labelFor` and
 * `snapDown`.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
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
/** Tolerance for "this ratio is exactly 1/N" against float rounding. */
const EXACT = 1e-6;

/**
 * A zoom label that cannot lie.
 *
 * The previous version rounded: `1/${Math.round(1 / zoom)}×`, so every fit
 * scale in (0.4, 0.667) printed "1/2×". A 1024² sheet fitting at 0.544 was
 * labelled "Fit 1/2×" — 9 % off, and up to 33 % at the edge of that range.
 * That is not a cosmetic error: with `image-rendering: pixelated`, a
 * fractional ratio drops whole rows and columns, so a 1–2 px stroke can vanish
 * at exactly the survey zoom where mis-detections are hunted
 * (`test/fixtures/thin-strokes.png`). `1/N ×` now means *exactly* 1/N, and
 * anything else prints as the percentage it actually is.
 */
export function labelFor(zoom: number): string {
  if (zoom >= 1) {
    const whole = Math.round(zoom);
    return Math.abs(zoom - whole) < EXACT ? `${whole}×` : `${Math.round(zoom * 100)}%`;
  }
  const inverse = 1 / zoom;
  const whole = Math.round(inverse);
  return Math.abs(inverse - whole) < EXACT ? `1/${whole}×` : `${Math.round(zoom * 100)}%`;
}

/** True when `zoom` samples a whole number of pixels in one direction or the other. */
export function isWholeRatio(zoom: number): boolean {
  if (zoom >= 1) return Math.abs(zoom - Math.round(zoom)) < EXACT;
  const inverse = 1 / zoom;
  return Math.abs(inverse - Math.round(inverse)) < EXACT;
}

/**
 * The largest exact step that still shows the whole sheet. Rounding to the
 * *nearest* reciprocal can round up, which crops the survey view — the one
 * thing Fit exists to prevent — so this always rounds down.
 */
export function snapDown(scale: number): number {
  let best = MIN_ZOOM;
  for (const step of ZOOM_STEPS) {
    if (step <= scale + EXACT) best = step;
  }
  return best;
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
  const pickerRef = useRef<HTMLDivElement>(null);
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

  // Ctrl + scroll is bound natively, with `{ passive: false }`.
  //
  // React 19 registers its `wheel` root listener as *passive*, so
  // `event.preventDefault()` inside an `onWheel` prop is a no-op that logs an
  // "Unable to preventDefault inside passive event listener" warning: the
  // documented Ctrl+scroll zoom stepped the zoom *and* let the browser scroll
  // the page underneath it. Only a listener registered non-passively on the
  // node itself can stop that.
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onWheel = (event: globalThis.WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const canvas = canvasRef.current;
      if (canvas) {
        // Remember the source pixel under the cursor; the layout effect below
        // puts it back under the cursor once the new size is committed.
        const box = canvas.getBoundingClientRect();
        anchorRef.current = {
          sourceX: (event.clientX - box.left) / Math.max(0.0001, scaleRef.current),
          sourceY: (event.clientY - box.top) / Math.max(0.0001, scaleRef.current),
          clientX: event.clientX,
          clientY: event.clientY,
        };
      }
      stepZoom(event.deltaY < 0 ? 1 : -1);
    };
    scroller.addEventListener('wheel', onWheel, { passive: false });
    return () => scroller.removeEventListener('wheel', onWheel);
  }, [stepZoom]);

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

  /**
   * The APG radio-group key map, on the group rather than on each radio, so one
   * handler owns the whole choice.
   *
   * Selection and focus move *together*: in a radio group the focused option is
   * the chosen one, which is why arrows here change the preview surface rather
   * than only walking between options. Both axes are bound because the group is
   * a horizontal row that a screen-reader user may be driving with either.
   * Arrows wrap; Home and End are a superset of the pattern, not part of it, and
   * cost nothing.
   */
  const onPickerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      const count = PREVIEW_SURFACES.length;
      const current = PREVIEW_SURFACES.findIndex((option) => option.value === surface);
      const step = (delta: number): number => (current + delta + count) % count;
      let target: number | null = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = step(1);
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = step(-1);
      else if (event.key === 'Home') target = 0;
      else if (event.key === 'End') target = count - 1;
      if (target === null) return;

      const next = PREVIEW_SURFACES[target];
      if (!next) return;
      event.preventDefault();
      event.stopPropagation();
      onSurfaceChange(next.value);
      // Focus follows the choice in the same tick. The node already exists —
      // only its `tabIndex` changes on the next render — so this cannot land on
      // an unmounted element.
      pickerRef.current
        ?.querySelector<HTMLElement>(`button[data-surface="${next.value}"]`)
        ?.focus();
    },
    [surface, onSurfaceChange],
  );

  const displayWidth = Math.max(1, Math.round(sourceWidth * scale));
  const displayHeight = Math.max(1, Math.round(sourceHeight * scale));
  const gridStep = scale >= GRID_MIN_ZOOM ? scale : null;
  const snapTarget = snapDown(fitScale);
  const fitIsExact = isWholeRatio(fitScale);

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
          {/* Fit prints the percentage it actually resolved to. `1/N ×` is
              reserved for the exact sampling ratios, so a label that reads
              like a whole ratio is one. */}
          <span className="zoom__value" aria-live="polite">
            {zoom === 'fit' ? `Fit (${Math.round(fitScale * 100)}%)` : labelFor(zoom)}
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
          {/* Fit is a measured ratio, so it is almost never a whole sampling
              ratio, and a fractional one drops rows and columns with smoothing
              off. This is the survey view made pixel-exact: the largest whole
              ratio that still shows the entire sheet — rounded *down*, because
              rounding up would crop the thing Fit exists to show. */}
          <Button
            size="sm"
            onClick={() => setZoom(snapTarget)}
            disabledReason={
              fitIsExact
                ? `Fit is already ${labelFor(fitScale)} — every source pixel is a whole number of screen pixels`
                : undefined
            }
            title="Snap to the largest whole sampling ratio that still shows the whole sheet"
          >
            Snap {labelFor(snapTarget)}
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
          {/*
            A real radio group, because it announces itself as one.
            `role="radiogroup"` over three `role="radio"` children is a promise
            to assistive technology — one stop in the tab order, arrows move the
            choice — and it used to be three separate tab stops with no key
            handler at all. Announcing semantics you have not implemented is
            worse for a screen-reader user than plain buttons would have been:
            they are told "1 of 3, use arrow keys", and the arrow keys do
            nothing. The pattern is W3C APG's:
            https://www.w3.org/WAI/ARIA/apg/patterns/radio/
          */}
          <div
            ref={pickerRef}
            className="surface-picker__options"
            role="radiogroup"
            aria-labelledby="surface-picker-label"
            onKeyDown={onPickerKeyDown}
          >
            {PREVIEW_SURFACES.map((option) => (
              <button
                key={option.value}
                type="button"
                className="surface-picker__option"
                role="radio"
                aria-checked={surface === option.value}
                data-surface={option.value}
                // Roving tabindex: the checked radio is the group's single tab
                // stop, so Tab walks *past* the group rather than through it.
                tabIndex={surface === option.value ? 0 : -1}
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
        fineChecker={scale >= GRID_MIN_ZOOM}
        surfaceProps={{
          ref: scrollRef,
          ...(spaceHeld ? { 'data-panning': true } : {}),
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
