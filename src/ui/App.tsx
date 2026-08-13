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
import { triggerDownload } from '../core/export/download';
import { isCancelled } from '../core/imageOps';
import { sha256Hex } from '../core/hash';
import {
  adoptSessionFromLocation,
  devSignIn,
  getSessionToken,
  probeCapability,
  type GenerationCapability,
} from '../core/generationClient';
import type { ProcessingOptions } from '../core/contracts';
import type { RgbColor } from '../core/imageOps';
import { setFocusedSprite, setJob } from './dispatch';
import { runExport } from './export';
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

/**
 * One sentence for every cancelled run, detection or export. Both stop the same
 * way — nothing written, nothing changed — so they must not read as two
 * different outcomes.
 */
const CANCELLED_MESSAGE = 'Cancelled — nothing was changed';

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

  // The options the sprites on screen were actually produced with. Comparing
  // them to the live options is the only way the UI can say "what you changed
  // has not been applied yet" instead of implying the canvas already reflects it.
  const [appliedOptions, setAppliedOptions] = useState<ProcessingOptions | null>(null);

  const fileRef = useRef<File | null>(null);
  const jobRef = useRef<{ cancel(): void } | null>(null);
  const runSeq = useRef(0);
  const exportCancelled = useRef(false);

  // Adopt a session before asking the service anything: `probeCapability`
  // answers "unavailable" without a request when there is no token, so without
  // this the whole metered path is unreachable and every failure looks like an
  // outage. A `?session=` parameter is the hosted hand-off; `devSignIn` is the
  // local-only fallback the dev service exposes under SPRITE_DEV_LOGIN.
  // Availability stays a probed condition, never a hostname check
  // (TARGET.md outcome 3; the `src/app.ts:714-731` gap this build replaces).
  useEffect(() => {
    let live = true;
    void (async () => {
      if (!getSessionToken()) {
        adoptSessionFromLocation();
        if (!getSessionToken() && import.meta.env.DEV) await devSignIn();
      }
      const result = await probeCapability();
      if (live) setCapability(result);
    })();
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
      setAppliedOptions(runOptions);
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
    // UI is idle immediately regardless of how long teardown takes. The export
    // reads the same intent from its own flag — between measure bands, between
    // sprites inside the archive, and either side of the DEFLATE pass — and
    // ends in this same state, with no partial file and nothing changed.
    runSeq.current += 1;
    exportCancelled.current = true;
    jobRef.current?.cancel();
    jobRef.current = null;
    setJob({ status: 'idle', ratio: 0, message: CANCELLED_MESSAGE });
  }, []);

  const newImage = useCallback(() => {
    runSeq.current += 1;
    jobRef.current?.cancel();
    jobRef.current = null;
    fileRef.current = null;
    setPreview(null);
    setAppliedOptions(null);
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
    exportCancelled.current = false;
    setJob({ status: 'running', ratio: 0, message: 'Preparing export' });
    try {
      const { blob } = await runExport({
        sprites: selected,
        source: {
          name: currentSource.name,
          width: currentSource.width,
          height: currentSource.height,
          hash: currentSource.hash,
        },
        options: state.options,
        signal: {
          get cancelled() {
            return exportCancelled.current;
          },
        },
        // A tick that lands after Cancel must not resurrect the running state:
        // the archive reports from inside its own loop, so one can be in flight
        // at the moment the button is pressed.
        onProgress: ({ ratio, message }) => {
          if (!exportCancelled.current) setJob({ status: 'running', ratio, message });
        },
      });
      if (exportCancelled.current) return;
      triggerDownload(blob, `${baseNameFromFile(currentSource.name)}_sprites.zip`);
      setJob({
        status: 'done',
        ratio: 1,
        message: `Exported ${selected.length} sprite${selected.length === 1 ? '' : 's'} plus manifest.json`,
      });
    } catch (cause) {
      if (isCancelled(cause)) {
        // Word for word what a cancelled detection says, because it means the
        // same thing: the run stopped, no file was written, no sprite changed.
        setJob({ status: 'idle', ratio: 0, message: CANCELLED_MESSAGE });
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
      setJob({ status: 'error', ratio: 0, message: 'Export failed' });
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
  const optionsStale =
    appliedOptions !== null &&
    sprites.length > 0 &&
    (Object.keys(options) as (keyof ProcessingOptions)[]).some(
      (key) => options[key] !== appliedOptions[key],
    );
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
        <StatusBar
          job={job}
          onCancel={cancel}
          cancelTitle={
            exporting
              ? 'Stop the export — no file is written and no sprite changes'
              : 'Stop the detection run'
          }
        />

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
                stale={optionsStale}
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
                stale={optionsStale}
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
