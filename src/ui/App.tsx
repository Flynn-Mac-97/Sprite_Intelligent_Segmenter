/**
 * App shell: import → detect → correct → review → name → export, in one screen.
 *
 * The shell owns what the model deliberately does not — the theme, the preview
 * surface and the live pipeline handle — and pushes everything else through
 * the store. Job progress and focus go through `store.replace`, which
 * `src/state/store.ts` keeps out of the undo stack on purpose; every user edit
 * goes through a command.
 *
 * The pipeline handle lives in a ref so Cancel is a synchronous call rather
 * than a round trip through React state (TARGET.md outcome 2: cancel effective
 * within 200 ms).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { store, useStore } from '../state/store';
import { analyze } from '../core/pipelineClient';
import { buildManifest } from '../core/manifest/build';
import { exportArchive, resolveExportPlan } from '../core/export/zip';
import { triggerDownload } from '../core/export/download';
import { sha256Hex } from '../core/hash';
import { probeCapability, type GenerationCapability } from '../core/generationClient';
import type { ProcessingOptions } from '../core/contracts';
import type { RgbColor } from '../core/imageOps';
import { setFocusedSprite, setJob } from './dispatch';
import { generateAlternatives } from './generate';
import { baseNameFromFile, spritesFromResult } from './sprites';
import { DropZone } from './panels/DropZone';
import { GenerationPanel } from './panels/GenerationPanel';
import { HeaderBar } from './panels/HeaderBar';
import { OptionsPanel } from './panels/OptionsPanel';
import { ResultsPanel } from './panels/ResultsPanel';
import { ShortcutsDialog } from './panels/ShortcutsDialog';
import { StatusBar } from './panels/StatusBar';
import { WorkspacePanel } from './panels/WorkspacePanel';
import { PreviewSurfaceProvider, type PreviewSurface } from './primitives/previewSurface';
import { Button } from './primitives/Button';
import { useTheme } from './primitives/theme';

export function App() {
  const source = useStore((state) => state.source);
  const sprites = useStore((state) => state.sprites);
  const options = useStore((state) => state.options);
  const job = useStore((state) => state.job);
  const focusedId = useStore((state) => state.focusedSpriteId);

  const { theme, toggle: toggleTheme } = useTheme();
  const [surface, setSurface] = useState<PreviewSurface>('checker');
  const [preview, setPreview] = useState<CanvasImageSource | null>(null);
  const [background, setBackground] = useState<RgbColor>({ r: 0, g: 0, b: 0 });
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [capability, setCapability] = useState<GenerationCapability>({
    available: false,
    reason: 'Checking the generation service…',
  });

  const fileRef = useRef<File | null>(null);
  const jobRef = useRef<{ cancel(): void } | null>(null);
  const runSeq = useRef(0);

  // Availability is a probed condition, never a hostname check
  // (TARGET.md outcome 3; the `src/app.ts:714-731` gap this build replaces).
  useEffect(() => {
    let live = true;
    void probeCapability().then((result) => {
      if (live) setCapability(result);
    });
    return () => {
      live = false;
    };
  }, []);

  // ── Detection ───────────────────────────────────────────────────────────

  const runAnalyze = useCallback(async (file: File, runOptions: ProcessingOptions) => {
    const runId = ++runSeq.current;
    setError(null);
    setJob({ status: 'running', ratio: 0, message: 'Decoding image…' });

    try {
      const bytes = await file.arrayBuffer();
      const hash = await sha256Hex(bytes);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: file.type || 'image/png' }));
      if (runId !== runSeq.current) return;

      // `analyze` does not transfer the bitmap, so this copy stays usable for
      // re-runs and for re-cropping edited regions.
      const handle = analyze(bitmap, runOptions, (progress) => {
        if (runId !== runSeq.current) return;
        setJob({ status: 'running', stage: progress.stage, ratio: progress.ratio });
      });
      jobRef.current = handle;

      const result = await handle.result;
      if (runId !== runSeq.current) return;

      const detected = spritesFromResult(result, baseNameFromFile(file.name));
      // A fresh detection makes every queued command meaningless: their undo
      // closures restore sprites from the run just discarded, so one Ctrl+Z
      // after a re-run would swap the new sprites for the old ones.
      store.clearHistory();
      store.replace({
        ...store.getState(),
        source: { name: file.name, width: bitmap.width, height: bitmap.height, hash, bitmap },
        sprites: detected,
        focusedSpriteId: detected[0]?.id ?? null,
        job: {
          status: 'done',
          ratio: 1,
          message: `${detected.length} sprite${detected.length === 1 ? '' : 's'} detected in ${Math.round(result.elapsedMs)} ms`,
        },
      });
      // The preview bitmap is drawn, not copied: a full-sheet canvas copy is a
      // 4096²-sized synchronous draw on the main thread for nothing.
      setPreview(result.preview);
      setBackground(result.background);
    } catch (cause) {
      if (runId !== runSeq.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      setJob({ status: 'error', ratio: 0, message });
      setError(message);
    } finally {
      if (runId === runSeq.current) jobRef.current = null;
    }
  }, []);

  const importFile = useCallback(
    (file: File) => {
      fileRef.current = file;
      void runAnalyze(file, store.getState().options);
    },
    [runAnalyze],
  );

  const rerun = useCallback(() => {
    const file = fileRef.current;
    if (file) void runAnalyze(file, store.getState().options);
  }, [runAnalyze]);

  const cancel = useCallback(() => {
    // Bump the run id first: whatever the pipeline does next is ignored, so the
    // UI is idle immediately regardless of how long teardown takes.
    runSeq.current += 1;
    jobRef.current?.cancel();
    jobRef.current = null;
    setJob({ status: 'idle', ratio: 0, message: 'Cancelled — options are unchanged' });
  }, []);

  const newImage = useCallback(() => {
    runSeq.current += 1;
    jobRef.current?.cancel();
    jobRef.current = null;
    fileRef.current = null;
    setPreview(null);
    // Same reason as a re-run, and worse: undoing into a discarded sheet would
    // repopulate sprites while `source` is null.
    store.clearHistory();
    store.replace({
      ...store.getState(),
      source: null,
      sprites: [],
      focusedSpriteId: null,
      job: { status: 'idle', ratio: 0, message: 'Ready for an image' },
    });
  }, []);

  // ── Export ──────────────────────────────────────────────────────────────

  const exportSelected = useCallback(async () => {
    const state = store.getState();
    const selected = state.sprites.filter((sprite) => sprite.selected);
    const currentSource = state.source;
    if (!currentSource || selected.length === 0) return;

    setExporting(true);
    setError(null);
    try {
      // One scaling decision, shared by the manifest and the archive, so
      // `auto` per-sprite detection cannot drift between them.
      const plan = await resolveExportPlan(selected, state.options.exportScale);
      const manifest = await buildManifest({
        sprites: selected.map((sprite, index) => ({
          sprite,
          scale: plan[index]?.scale,
          size: plan[index]?.size,
          sourceHash: currentSource.hash,
        })),
        source: {
          name: currentSource.name,
          width: currentSource.width,
          height: currentSource.height,
          hash: currentSource.hash,
        },
        options: state.options,
        scale: state.options.exportScale,
      });
      const blob = await exportArchive({
        sprites: selected,
        manifest,
        scale: state.options.exportScale,
      });
      triggerDownload(blob, `${baseNameFromFile(currentSource.name)}_sprites.zip`);
      setJob({
        status: 'done',
        ratio: 1,
        message: `Exported ${selected.length} sprite${selected.length === 1 ? '' : 's'} plus manifest.json`,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setExporting(false);
    }
  }, []);

  // ── Generation ──────────────────────────────────────────────────────────

  const generate = useCallback(
    async (request: {
      prompt: string;
      count: number;
      styleReferences: { dataUrl: string; name: string }[];
    }) => {
      const state = store.getState();
      const selected = state.sprites.filter((sprite) => sprite.selected);
      if (!state.source || selected.length === 0) return;

      setGenerating(true);
      setError(null);
      try {
        const outcome = await generateAlternatives({
          sprites: selected,
          prompt: request.prompt,
          count: request.count,
          styleReferences: request.styleReferences,
          sourceHash: state.source.hash,
        });
        setJob({
          status: outcome.failures.length > 0 ? 'error' : 'done',
          ratio: 1,
          message: `Added ${outcome.added} alternative${outcome.added === 1 ? '' : 's'} across ${outcome.succeeded.length} sprite${outcome.succeeded.length === 1 ? '' : 's'}${
            outcome.failures.length > 0 ? `; ${outcome.failures.length} failed` : ''
          }`,
        });
        if (outcome.failures.length > 0) {
          // Name the sprites that failed and what to do — a partial run must
          // not read as a total one, and the successful ones stay charged.
          const first = outcome.failures[0];
          const others = outcome.failures.length - 1;
          setError(
            `${first?.spriteName ?? 'A sprite'} failed: ${first?.message ?? 'unknown error'}` +
              `${first?.next ? ` ${first.next}` : ''}` +
              `${others > 0 ? ` (${others} more failed; retrying charges only the failures.)` : ' Retrying charges only the failures.'}`,
          );
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setGenerating(false);
      }
    },
    [],
  );

  // ── Global keys ─────────────────────────────────────────────────────────

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === '?' && !isTextEntry(event.target)) {
        event.preventDefault();
        setShowShortcuts(true);
        return;
      }
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      if (isTextEntry(event.target)) return; // a text field owns its own undo stack
      event.preventDefault();
      if (key === 'y' || event.shiftKey) store.redo();
      else store.undo();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const selectedCount = sprites.filter((sprite) => sprite.selected).length;
  const focusedSprite = sprites.find((sprite) => sprite.id === focusedId) ?? null;

  return (
    <PreviewSurfaceProvider value={surface}>
      <HeaderBar
        theme={theme}
        onToggleTheme={toggleTheme}
        onNewImage={newImage}
        onShowShortcuts={() => setShowShortcuts(true)}
      />

      <main className="app-main" data-preview-surface={surface}>
        <StatusBar job={job} onCancel={cancel} />

        {error ? (
          <div className="notice notice--danger" role="alert">
            <span>{error}</span>
            <Button size="sm" variant="danger" onClick={() => setError(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}

        {source ? (
          <div className="layout">
            <div className="layout__side">
              <OptionsPanel
                onRerun={rerun}
                rerunDisabledReason={
                  job.status === 'running'
                    ? 'A detection run is already going'
                    : fileRef.current
                      ? undefined
                      : 'Re-import the image to run detection again'
                }
              />
              <GenerationPanel
                sprite={focusedSprite}
                selectedCount={selectedCount}
                availability={capability}
                busy={generating}
                onGenerate={(request) => void generate(request)}
              />
            </div>

            <div className="layout__main">
              <WorkspacePanel
                preview={preview}
                sourceWidth={source.width}
                sourceHeight={source.height}
                sprites={sprites}
                focusedId={focusedId}
                onFocus={setFocusedSprite}
                crops={{ cleaned: preview, background }}
                surface={surface}
                onSurfaceChange={setSurface}
              />
              <ResultsPanel
                sprites={sprites}
                options={options}
                focusedId={focusedId}
                onFocus={setFocusedSprite}
                onExport={() => void exportSelected()}
                exportDisabledReason={
                  exporting
                    ? 'Export in progress'
                    : job.status === 'running'
                      ? 'Wait for detection to finish'
                      : undefined
                }
              />
            </div>
          </div>
        ) : (
          <DropZone
            onFile={importFile}
            disabledReason={
              job.status === 'running' ? 'An image is already being processed' : undefined
            }
          />
        )}
        <ShortcutsDialog isOpen={showShortcuts} onOpenChange={setShowShortcuts} />
      </main>
    </PreviewSurfaceProvider>
  );
}

function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
