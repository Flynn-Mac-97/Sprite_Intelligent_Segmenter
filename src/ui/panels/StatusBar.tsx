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
}

export function StatusBar({ job, onCancel }: StatusBarProps) {
  const running = job.status === 'running';
  const percent = Math.round(Math.min(1, Math.max(0, job.ratio)) * 100);
  const stageLabel = job.stage ? STAGE_LABEL[job.stage] : null;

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
            aria-label="Detection progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${percent} percent`}
          >
            <div className="progress__fill" style={{ inlineSize: `${percent}%` }} />
          </div>

          <Button variant="danger" size="sm" onClick={onCancel} title="Stop the current detection run">
            Cancel
          </Button>
        </>
      ) : null}
    </section>
  );
}
