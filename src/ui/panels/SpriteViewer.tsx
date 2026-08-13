/**
 * Sprite viewer — a modal dialog built on `react-aria-components`.
 *
 * W3C APG dialog (modal) contract, which TARGET.md outcome 2 tests directly:
 *   - focus moves into the dialog on open (RAC focuses the dialog content);
 *   - Tab and Shift+Tab cycle inside it (`Modal` runs a focus scope with
 *     `contain`), the page behind is `aria-hidden` and inert;
 *   - Escape closes (`ModalOverlay` handles the key), as does the backdrop and
 *     the Close button;
 *   - focus returns to the element that opened it — the sprite card — because
 *     the focus scope restores on unmount.
 *
 * The preview is integer-scaled with smoothing off: a pixel artist judging a
 * sprite must see whole pixels, never resampled ones.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Dialog, Modal, ModalOverlay } from 'react-aria-components';
import type { SpriteData } from '../../core/contracts';
import { dispatchSetActiveAlternative } from '../dispatch';
import { Button } from '../primitives/Button';
import { usePreviewSurface } from '../primitives/previewSurface';
import { activeAlternative, activeAlternativeIndex, integerScale, paintAlternative } from '../sprites';

/**
 * From here a source pixel is at least four screen pixels, so a 16 px checker
 * cell stops being finer than the artwork it sits behind; the 8 px cell keeps
 * a lone transparent pixel reading as transparent. Same threshold as the
 * workspace pixel grid (`WorkspacePanel.GRID_MIN_ZOOM`).
 */
const FINE_CHECKER_ZOOM = 4;

export interface SpriteViewerProps {
  sprite: SpriteData | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  exportScale: number | 'auto';
}

export function SpriteViewer({ sprite, isOpen, onOpenChange, exportScale }: SpriteViewerProps) {
  const surface = usePreviewSurface();
  const bodyRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [box, setBox] = useState({ width: 640, height: 420 });

  const alternative = sprite ? activeAlternative(sprite) : null;
  const altIndex = sprite ? activeAlternativeIndex(sprite) : 0;
  const altCount = sprite?.alternatives.length ?? 0;
  const scale = alternative ? integerScale(alternative.width, alternative.height, box.width, box.height) : 1;
  const outScale = exportScale === 'auto' ? 1 : exportScale;

  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!element || !isOpen) return;
    const measure = () => setBox({ width: element.clientWidth - 32, height: element.clientHeight - 32 });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [isOpen]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !alternative || !isOpen) return;
    paintAlternative(canvas, alternative, scale);
  }, [alternative, scale, isOpen]);

  // APG: focus must be inside the dialog while it is open, and it is what makes
  // Escape work at all — react-aria listens for the key on the dialog subtree,
  // so focus left on <body> would leave the dialog unclosable. react-aria's own
  // autofocus can miss when the opening interaction was not a trusted event, so
  // this backstops it on open and after each re-render of the content.
  useEffect(() => {
    if (!isOpen) return;
    const pull = () => {
      const dialog = dialogRef.current;
      if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
    };
    pull();
    // Timers, not animation frames: a backgrounded tab stops painting but keeps
    // running timers, and the dialog must be operable either way.
    const timers = [0, 32, 120].map((delay) => window.setTimeout(pull, delay));
    return () => timers.forEach(window.clearTimeout);
  }, [isOpen]);

  function step(delta: number): void {
    if (!sprite || altCount < 2) return;
    const next = sprite.alternatives[(altIndex + delta + altCount) % altCount];
    if (next) dispatchSetActiveAlternative(sprite.id, next.id);
  }

  // The arrow keys are bound natively, on the dialog element itself.
  //
  // Two reasons it cannot be a React prop on a child. react-aria focuses the
  // dialog container on open, so a handler on `.viewer__inner` never sees the
  // keydown until the user has Tabbed onto a control — a precondition the
  // published keyboard map does not have. And `<Dialog onKeyDown>` is silently
  // dropped: `filterDOMProps`' global-event allowlist covers pointer, mouse,
  // touch, scroll and animation events, but no keyboard ones, so the prop never
  // reaches the DOM. A listener on the node itself catches the opening state
  // and every control inside it, because keydown bubbles.
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    const node = dialogRef.current;
    if (!node || !isOpen) return;
    const onArrow = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepRef.current(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepRef.current(1);
      }
    };
    node.addEventListener('keydown', onArrow);
    return () => node.removeEventListener('keydown', onArrow);
  }, [isOpen]);

  return (
    <ModalOverlay className="viewer-overlay" isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className="viewer-modal">
        <Dialog ref={dialogRef} className="viewer" aria-labelledby="viewer-title">
          {({ close }) => (
            <div className="viewer__inner">
              <header className="viewer__head">
                <h2 className="viewer__title" id="viewer-title">
                  {sprite?.name ?? 'Sprite'}
                </h2>
                <dl className="viewer__facts">
                  <div>
                    <dt>Source</dt>
                    <dd>
                      {alternative?.width ?? 0} × {alternative?.height ?? 0} px
                    </dd>
                  </div>
                  <div>
                    <dt>Export</dt>
                    <dd>
                      {Math.round((alternative?.width ?? 0) * outScale)} ×{' '}
                      {Math.round((alternative?.height ?? 0) * outScale)} px
                      {exportScale === 'auto' ? ' (auto)' : ` (${outScale}×)`}
                    </dd>
                  </div>
                  <div>
                    <dt>Preview</dt>
                    <dd>{scale}× nearest neighbour</dd>
                  </div>
                </dl>
                <div className="stepper">
                  <Button
                    size="sm"
                    onClick={() => step(-1)}
                    disabledReason={altCount < 2 ? 'Only one alternative' : undefined}
                    title="Left arrow"
                  >
                    ‹ Alt
                  </Button>
                  <span className="stepper__value">
                    {altIndex + 1}/{Math.max(1, altCount)} · {alternative?.label ?? 'Original'}
                  </span>
                  <Button
                    size="sm"
                    onClick={() => step(1)}
                    disabledReason={altCount < 2 ? 'Only one alternative' : undefined}
                    title="Right arrow"
                  >
                    Alt ›
                  </Button>
                </div>
                <Button size="sm" variant="danger" onClick={close} title="Escape">
                  ✕ Close
                </Button>
              </header>

              <div
                ref={bodyRef}
                className="viewer__body preview-surface"
                data-preview-surface={surface}
                data-fine-checker={scale >= FINE_CHECKER_ZOOM || undefined}
              >
                <canvas ref={canvasRef} className="viewer__canvas" />
              </div>
            </div>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
