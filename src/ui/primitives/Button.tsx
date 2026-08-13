/**
 * The only button in the app.
 *
 * Norman, concretely:
 *   - affordance: one pressable shape, raised fill for the primary action.
 *   - constraints: an impossible action takes `disabledReason` instead of
 *     erroring on click. The button stays focusable so a keyboard user can
 *     still read the reason; `aria-disabled` tells AT it will not act.
 *   - visibility: toggle buttons carry `pressed`, so the current state is on
 *     the control rather than remembered by the user.
 */
import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';

export type ButtonVariant = 'primary' | 'ghost' | 'danger';
export type ButtonSize = 'md' | 'sm';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'disabled'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Set when the action cannot run right now. Shown to the user, never swallowed. */
  disabledReason?: string | undefined;
  /** Toggle state for buttons that hold a setting. */
  pressed?: boolean | undefined;
  /**
   * "Press me next." An accent *boundary*, never an accent fill — the fill is
   * reserved for the deliverable (see `PRINCIPLES.md`, token rules).
   */
  attention?: boolean | undefined;
  children?: ReactNode;
}

export function Button({
  variant = 'ghost',
  size = 'md',
  disabledReason,
  pressed,
  attention,
  className,
  onClick,
  title,
  children,
  ...rest
}: ButtonProps) {
  const inert = Boolean(disabledReason);

  function handleClick(event: MouseEvent<HTMLButtonElement>): void {
    if (inert) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  }

  return (
    <button
      {...rest}
      type={rest.type ?? 'button'}
      className={['btn', `btn--${variant}`, `btn--${size}`, className].filter(Boolean).join(' ')}
      aria-disabled={inert || undefined}
      aria-pressed={pressed}
      data-pressed={pressed || undefined}
      data-attention={attention && !inert ? 'true' : undefined}
      title={disabledReason ?? title}
      onClick={handleClick}
    >
      {children}
    </button>
  );
}
