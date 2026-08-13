/**
 * Theme handle. `index.html` stamps `<html data-theme>` before first paint, so
 * this hook only ever mirrors and updates what is already there — it must not
 * be the thing that decides the first frame.
 */
import { useCallback, useState } from 'react';

export type ThemeName = 'dark' | 'light';

const STORAGE_KEY = 'sis.theme';

function readTheme(): ThemeName {
  return document.documentElement.dataset['theme'] === 'light' ? 'light' : 'dark';
}

export function useTheme(): { theme: ThemeName; setTheme: (next: ThemeName) => void; toggle: () => void } {
  const [theme, setThemeState] = useState<ThemeName>(readTheme);

  const setTheme = useCallback((next: ThemeName) => {
    document.documentElement.dataset['theme'] = next;
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Private mode or blocked storage: the theme still applies for this session.
    }
    setThemeState(next);
  }, []);

  const toggle = useCallback(() => {
    setTheme(readTheme() === 'dark' ? 'light' : 'dark');
  }, [setTheme]);

  return { theme, setTheme, toggle };
}
