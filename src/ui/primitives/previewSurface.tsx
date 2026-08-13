/**
 * The surface a sprite is judged against. One choice governs the workspace
 * canvas, every card and the modal viewer, so alpha reads the same everywhere
 * (Norman: consistency). Values come from the `--preview-*` tokens.
 */
import { createContext, useContext, type ReactNode } from 'react';

export type PreviewSurface = 'checker' | 'dark' | 'light';

export const PREVIEW_SURFACES: ReadonlyArray<{ value: PreviewSurface; label: string }> = [
  { value: 'checker', label: 'Checker' },
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
];

const PreviewSurfaceContext = createContext<PreviewSurface>('checker');

export function PreviewSurfaceProvider(props: { value: PreviewSurface; children: ReactNode }) {
  return (
    <PreviewSurfaceContext.Provider value={props.value}>{props.children}</PreviewSurfaceContext.Provider>
  );
}

export function usePreviewSurface(): PreviewSurface {
  return useContext(PreviewSurfaceContext);
}
