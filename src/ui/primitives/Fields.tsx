/**
 * Form primitives. Every field shows its label, its *current value* and, when
 * it cannot be used, the reason — the three things Norman's visibility and
 * constraints principles ask a control to answer without being touched.
 */
import type { ChangeEvent, ReactNode } from 'react';

/**
 * The note under a control: either the reason it cannot be used, or its help.
 *
 * A reason is always visible — it explains why a control is inert. Plain help
 * is revealed on hover or focus, so nine detection fields do not cost nine
 * permanent sentences of vertical space. Two rules make that reveal honest:
 *
 *   - It is never `display: none`. A `display: none` node is not in the
 *     accessibility tree, so the `aria-describedby` every control below sets
 *     resolved to nothing and the help was unreachable to a screen reader.
 *     `styles/app.css` hides it with opacity instead, which keeps it exposed.
 *   - Its line is reserved whether it is showing or not, and anything longer
 *     than that line is drawn *over* the gap below rather than pushing it.
 *     Revealing help on hover used to shift every field under the pointer
 *     while the pointer was travelling toward them.
 */
function FieldNote({ id, note, reason }: { id: string; note: string; reason: boolean }) {
  if (reason) {
    return (
      <p className="field__note" id={id} data-kind="reason">
        {note}
      </p>
    );
  }
  return (
    <div className="field__help">
      <p className="field__note" id={id} data-kind="help">
        {note}
      </p>
    </div>
  );
}

interface FieldShellProps {
  id: string;
  label: string;
  /** Rendered next to the label; this is the "current value" readout. */
  value: ReactNode;
  help?: string | undefined;
  disabledReason?: string | undefined;
  children: (describedBy: string | undefined) => ReactNode;
}

function FieldShell({ id, label, value, help, disabledReason, children }: FieldShellProps) {
  const note = disabledReason ?? help;
  const noteId = note ? `${id}-note` : undefined;
  return (
    <div className="field" data-disabled={disabledReason ? 'true' : undefined}>
      <div className="field__head">
        <label className="field__label" htmlFor={id}>
          {label}
        </label>
        <span className="field__value">{value}</span>
      </div>
      {children(noteId)}
      {note && noteId ? (
        <FieldNote id={noteId} note={note} reason={Boolean(disabledReason)} />
      ) : null}
    </div>
  );
}

// ── Slider ────────────────────────────────────────────────────────────────

export interface SliderFieldProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** Unit suffix on the readout, e.g. `px` or `%`. */
  unit?: string;
  help?: string | undefined;
  disabledReason?: string | undefined;
  onChange: (value: number) => void;
}

export function SliderField({ unit = '', onChange, ...props }: SliderFieldProps) {
  const inert = Boolean(props.disabledReason);
  return (
    <FieldShell
      id={props.id}
      label={props.label}
      value={`${props.value}${unit}`}
      help={props.help}
      disabledReason={props.disabledReason}
    >
      {(describedBy) => (
        <input
          className="field__range"
          type="range"
          id={props.id}
          min={props.min}
          max={props.max}
          step={props.step ?? 1}
          value={props.value}
          disabled={inert}
          aria-describedby={describedBy}
          onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(Number(event.currentTarget.value))}
        />
      )}
    </FieldShell>
  );
}

// ── Select ────────────────────────────────────────────────────────────────

export interface SelectFieldProps {
  id: string;
  label: string;
  value: string;
  /** Human reading of `value`, shown next to the label. */
  valueLabel?: string;
  help?: string | undefined;
  disabledReason?: string | undefined;
  onChange: (value: string) => void;
  children: ReactNode;
}

export function SelectField({ onChange, children, valueLabel, ...props }: SelectFieldProps) {
  const inert = Boolean(props.disabledReason);
  return (
    <FieldShell
      id={props.id}
      label={props.label}
      value={valueLabel ?? props.value}
      help={props.help}
      disabledReason={props.disabledReason}
    >
      {(describedBy) => (
        <select
          className="field__select"
          id={props.id}
          value={props.value}
          disabled={inert}
          aria-describedby={describedBy}
          onChange={(event: ChangeEvent<HTMLSelectElement>) => onChange(event.currentTarget.value)}
        >
          {children}
        </select>
      )}
    </FieldShell>
  );
}

// ── Text ──────────────────────────────────────────────────────────────────

export interface TextFieldProps {
  id: string;
  label: string;
  value: string;
  placeholder?: string;
  maxLength?: number;
  help?: string | undefined;
  disabledReason?: string | undefined;
  onChange: (value: string) => void;
}

export function TextField({ onChange, ...props }: TextFieldProps) {
  const inert = Boolean(props.disabledReason);
  return (
    <FieldShell
      id={props.id}
      label={props.label}
      value={`${props.value.length}${props.maxLength ? `/${props.maxLength}` : ''}`}
      help={props.help}
      disabledReason={props.disabledReason}
    >
      {(describedBy) => (
        <input
          className="field__text"
          type="text"
          id={props.id}
          value={props.value}
          placeholder={props.placeholder}
          maxLength={props.maxLength}
          disabled={inert}
          aria-describedby={describedBy}
          onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(event.currentTarget.value)}
        />
      )}
    </FieldShell>
  );
}

// ── Toggle ────────────────────────────────────────────────────────────────

export interface ToggleFieldProps {
  id: string;
  label: string;
  value: boolean;
  onLabel?: string;
  offLabel?: string;
  help?: string | undefined;
  disabledReason?: string | undefined;
  onChange: (value: boolean) => void;
}

export function ToggleField({ onLabel = 'On', offLabel = 'Off', onChange, ...props }: ToggleFieldProps) {
  const inert = Boolean(props.disabledReason);
  const note = props.disabledReason ?? props.help;
  const noteId = note ? `${props.id}-note` : undefined;
  return (
    <div className="field field--toggle" data-disabled={props.disabledReason ? 'true' : undefined}>
      <div className="field__head">
        <label className="field__label" htmlFor={props.id}>
          {props.label}
        </label>
        <span className="field__value">{props.value ? onLabel : offLabel}</span>
      </div>
      <button
        type="button"
        id={props.id}
        className="switch"
        role="switch"
        aria-checked={props.value}
        aria-disabled={inert || undefined}
        aria-describedby={noteId}
        title={props.disabledReason}
        onClick={() => {
          if (inert) return;
          onChange(!props.value);
        }}
      >
        <span className="switch__track" aria-hidden="true">
          <span className="switch__thumb" />
        </span>
        <span className="switch__text">{props.value ? onLabel : offLabel}</span>
      </button>
      {note && noteId ? (
        <FieldNote id={noteId} note={note} reason={Boolean(props.disabledReason)} />
      ) : null}
    </div>
  );
}
