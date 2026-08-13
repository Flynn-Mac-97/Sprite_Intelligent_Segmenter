/**
 * Keyboard reference, on demand.
 *
 * The shortcuts used to be printed as two permanent `<kbd>` rows above the
 * canvas and the grid — visible, but paying for it with vertical space on
 * every frame of every session. Same information, same modal contract as the
 * sprite viewer, reachable from the header button or `?`.
 */
import { Dialog, Modal, ModalOverlay } from 'react-aria-components';
import { Button } from '../primitives/Button';

interface Shortcut {
  keys: string[];
  action: string;
}

const GROUPS: ReadonlyArray<{ title: string; items: Shortcut[] }> = [
  {
    title: 'Anywhere',
    items: [
      { keys: ['Ctrl', 'Z'], action: 'Undo (text fields keep their own undo)' },
      { keys: ['Ctrl', '⇧', 'Z'], action: 'Redo' },
      { keys: ['?'], action: 'Open this list' },
    ],
  },
  {
    title: 'Region overlay',
    items: [
      { keys: ['Tab'], action: 'Enter the overlay' },
      { keys: ['←', '↑', '↓', '→'], action: 'Walk to the nearest region in that direction' },
      { keys: ['Enter'], action: 'Start or confirm editing the focused region' },
      { keys: ['←', '↑', '↓', '→'], action: 'Nudge by 1 px while editing' },
      { keys: ['⇧', '+ arrows'], action: 'Resize from the east or south edge' },
      { keys: ['Ctrl', '+ arrows'], action: 'Ten pixels at a time' },
      { keys: ['Space'], action: 'Mark or unmark for merge' },
      { keys: ['M'], action: 'Merge the marked regions' },
      { keys: ['S'], action: 'Split vertically' },
      { keys: ['⇧', 'S'], action: 'Split horizontally' },
      { keys: ['A'], action: 'Add a region at the centre' },
      { keys: ['Del'], action: 'Remove the focused region' },
      { keys: ['Esc'], action: 'Leave edit mode, then clear marks' },
    ],
  },
  {
    title: 'Canvas',
    items: [
      { keys: ['+'], action: 'Zoom in' },
      { keys: ['−'], action: 'Zoom out' },
      { keys: ['0'], action: 'Fit the sheet to the panel' },
      { keys: ['Ctrl', '+ scroll'], action: 'Zoom at the pointer' },
      { keys: ['Space', '+ drag'], action: 'Pan (middle-drag also pans)' },
    ],
  },
  {
    title: 'Sprite grid',
    items: [
      { keys: ['←', '↑', '↓', '→'], action: 'Move between sprites' },
      { keys: ['Home', 'End'], action: 'First or last sprite' },
      { keys: ['Enter'], action: 'Open the viewer' },
      { keys: ['Space'], action: 'Include or exclude from the export' },
      { keys: ['F2'], action: 'Rename in place' },
      { keys: ['[', ']'], action: 'Previous or next alternative' },
      { keys: ['Del'], action: 'Delete the sprite' },
    ],
  },
  {
    title: 'Viewer',
    items: [
      { keys: ['Tab'], action: 'Cycles inside the dialog only' },
      { keys: ['←', '→'], action: 'Previous or next alternative' },
      { keys: ['Esc'], action: 'Close and return focus to the card' },
    ],
  },
];

export interface ShortcutsDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ShortcutsDialog({ isOpen, onOpenChange }: ShortcutsDialogProps) {
  return (
    <ModalOverlay className="viewer-overlay" isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className="shortcuts-modal">
        <Dialog className="viewer shortcuts" aria-labelledby="shortcuts-title">
          {({ close }) => (
            <div className="viewer__inner">
              <header className="viewer__head">
                <h2 className="viewer__title" id="shortcuts-title">
                  Keyboard shortcuts
                </h2>
                <Button size="sm" variant="danger" onClick={close} title="Escape">
                  ✕ Close
                </Button>
              </header>
              <div className="shortcuts__body">
                {GROUPS.map((group) => (
                  <section key={group.title} className="shortcuts__group">
                    <h3 className="shortcuts__group-title">{group.title}</h3>
                    <dl className="shortcuts__list">
                      {group.items.map((item) => (
                        <div key={`${group.title}-${item.action}`} className="shortcuts__row">
                          <dt>
                            {item.keys.map((key) => (
                              <kbd key={key}>{key}</kbd>
                            ))}
                          </dt>
                          <dd>{item.action}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ))}
              </div>
            </div>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
