/**
 * Job status. The live region is mounted for the whole session — a `role`
 * `status` element that appears only once work starts is usually missed by
 * assistive tech — and re-announces on every stage/ratio change.
 *
 * TARGET.md outcome 2: progress at least every 500 ms, cancel effective within
 * 200 ms. The 500 ms cadence is the pipeline's promise; this panel's job is to
 * render whatever arrives immediately, and to make Cancel one press away.
 */
import type { PipelineStage } from '../../core/contracts';
import type { JobState } from '../../state/store';
import { Button } from '../primitives/Button';

const STAGE_LABEL: Record<PipelineStage, string> = {
  sampling: 'Sampling background',
  'removing-bg': 'Removing background',
  slicing: 'Finding sprite regions',
  cropping: 'Cropping sprites',
};

export interface StatusBarProps {
  job: JobState;
  onCancel: () => void;
  /** What Cancel would stop right now, e.g. "Stop the export". */
  cancelTitle?: string;
}

export function StatusBar({ job, onCancel, cancelTitle }: StatusBarProps) {
  const running = job.status === 'running';
  const percent = Math.round(Math.min(1, Math.max(0, job.ratio)) * 100);
  const stageLabel = job.stage ? STAGE_LABEL[job.stage] : null;
  // The bar is not always a detection: export and import run through the same
  // status line, so the accessible name comes from whatever is actually
  // running — the pipeline's stage, or the job's own message.
  const progressLabel = stageLabel ?? job.message ?? 'Job progress';

  const line =
    job.status === 'running'
      ? // A pipeline job names its stage; export and import name themselves in
        // the message. Either way the line says what is happening, not "Working".
        `${stageLabel ?? job.message ?? 'Working'} — ${percent}%`
      : job.status === 'error'
        ? (job.message ?? 'Processing failed')
        : job.status === 'done'
          ? (job.message ?? 'Detection complete')
          : (job.message ?? 'Idle');

  return (
    <section className="statusbar" data-status={job.status}>
      <div className="statusbar__text" role="status" aria-live="polite">
        <span className="statusbar__dot" aria-hidden="true" />
        <span className="statusbar__line">{line}</span>
      </div>

      {/* Track and Cancel exist only while there is something to track or
          cancel: a permanently full bar is the loudest thing on a screen where
          nothing is happening, and a Cancel button that can never do anything
          is an affordance that lies. */}
      {running ? (
        <>
          <div
            className="progress"
            role="progressbar"
            aria-label={progressLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent} percent`}
          >
            <div className="progress__fill" style={{ inlineSize: `${percent}%` }} />
          </div>

          {/* Live for the whole run, every phase of it. Both the pipeline and
              `core/export/zip` take a cancel signal and check it between units
              of work, so there is no stretch of a job where this button is
              present but inert. */}
          <Button
            variant="danger"
            size="sm"
            onClick={onCancel}
            title={cancelTitle ?? 'Stop the current run'}
          >
            Cancel
          </Button>
        </>
      ) : null}
    </section>
  );
}
