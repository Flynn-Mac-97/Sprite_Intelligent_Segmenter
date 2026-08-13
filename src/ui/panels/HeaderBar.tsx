/**
 * App header: what is loaded, what will be undone, and which theme is on.
 *
 * The undo/redo buttons name the command they will reverse (`useHistory`
 * labels) so history is visible instead of guessed — the same labels the
 * Ctrl/Cmd+Z shortcuts act on.
 */
import { useHistory, useStore, store } from '../../state/store';
import { Button } from '../primitives/Button';
import type { ThemeName } from '../primitives/theme';

export interface HeaderBarProps {
  theme: ThemeName;
  onToggleTheme: () => void;
  onNewImage: () => void;
  onShowShortcuts: () => void;
}

export function HeaderBar({ theme, onToggleTheme, onNewImage, onShowShortcuts }: HeaderBarProps) {
  const source = useStore((state) => state.source);
  const history = useHistory();

  return (
    <header className="app-header">
      <div className="app-header__brand">
        <span className="app-header__mark" aria-hidden="true">
          ▣
        </span>
        <h1 className="app-header__title">Sprite Intelligent Segmenter</h1>
      </div>

      <div className="app-header__source">
        {source ? (
          <>
            <span className="app-header__file" title={source.name}>
              {source.name}
            </span>
            <span className="app-header__dims">
              {source.width} × {source.height} px
            </span>
          </>
        ) : (
          <span className="app-header__dims">No image loaded</span>
        )}
      </div>

      <div className="app-header__actions">
        <Button
          onClick={() => store.undo()}
          disabledReason={history.canUndo ? undefined : 'Nothing to undo yet'}
          title="Ctrl/Cmd + Z"
        >
          ↶ Undo
          <span className="btn__hint">{history.canUndo ? (history.undoLabel ?? 'last change') : '—'}</span>
        </Button>
        <Button
          onClick={() => store.redo()}
          disabledReason={history.canRedo ? undefined : 'Nothing to redo'}
          title="Ctrl/Cmd + Shift + Z"
        >
          ↷ Redo
          <span className="btn__hint">{history.canRedo ? (history.redoLabel ?? 'next change') : '—'}</span>
        </Button>
        <Button
          onClick={onNewImage}
          disabledReason={source ? undefined : 'No image is loaded'}
          title="Discard this sheet and import another"
        >
          ✕ New image
        </Button>
        <Button onClick={onShowShortcuts} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
          ?
        </Button>
        <Button onClick={onToggleTheme} title="Switch between the dark and light token sets">
          {theme === 'dark' ? '☾' : '☀'} Theme
          <span className="btn__hint">{theme === 'dark' ? 'Dark' : 'Light'}</span>
        </Button>
      </div>
    </header>
  );
}
