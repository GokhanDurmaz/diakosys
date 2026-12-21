import { useEffect, useRef, useState } from 'react';
import { RefreshCw, type LucideIcon } from 'lucide-react';
import { Button, type ButtonProps } from './button';
import { cn } from '../../theme/hooks';

/**
 * RefreshButton — a Button that drives one refresh operation with the
 * reusable Slate Pulse animation.
 *
 * Each instance owns its loading state: while a refresh is in flight the
 * button ignores further clicks (no duplicate requests), curved motion
 * trails flow around the icon, and the icon pulses with a soft slate
 * light. When the operation settles the trails converge into the icon and
 * fade on success, or a brief restrained nudge tints the icon toward the
 * destructive tone on failure, before returning to idle. Under
 * prefers-reduced-motion the animation degrades to static cues.
 *
 * `onRefresh` must resolve `true` when the refresh settled successfully
 * and `false` (or reject) when it failed; pages keep their own error
 * handling — the boolean only steers the animation state.
 */

type RefreshPhase = 'idle' | 'loading' | 'success' | 'error';

const SUCCESS_SETTLE_MS = 700;
const ERROR_HOLD_MS = 1_200;

interface RefreshButtonProps extends Omit<ButtonProps, 'onClick'> {
  onRefresh: () => Promise<boolean>;
  icon?: LucideIcon;
}

export function RefreshButton({
  onRefresh,
  icon: Icon = RefreshCw,
  className,
  children,
  ...props
}: RefreshButtonProps) {
  const [phase, setPhase] = useState<RefreshPhase>('idle');
  const busyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = () => {
    // A refresh already in flight keeps its own loading state; a second
    // click must never fire a duplicate request.
    if (busyRef.current) return;
    busyRef.current = true;
    setPhase('loading');

    void (async () => {
      let succeeded = false;
      try {
        succeeded = await onRefresh();
      } catch {
        succeeded = false;
      }
      busyRef.current = false;
      setPhase(succeeded ? 'success' : 'error');
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(
        () => setPhase('idle'),
        succeeded ? SUCCESS_SETTLE_MS : ERROR_HOLD_MS,
      );
    })();
  };

  return (
    <Button aria-busy={phase === 'loading'} onClick={handleClick} className={className} {...props}>
      <span className={cn('slate-pulse', `slate-pulse--${phase}`)}>
        <svg className="slate-pulse__trails !h-7 !w-7" viewBox="0 0 28 28" aria-hidden="true">
          <path className="slate-pulse__trail" pathLength={100} d="M 3.5 14 A 10.5 10.5 0 0 1 14 3.5" />
          <path className="slate-pulse__trail" pathLength={100} d="M 24.5 14 A 10.5 10.5 0 0 1 14 24.5" />
          <path
            className="slate-pulse__trail slate-pulse__trail--accent"
            pathLength={100}
            d="M 14 7 A 7 7 0 0 1 21 14"
          />
        </svg>
        <Icon className={cn('slate-pulse__icon h-4 w-4')} />
      </span>
      {children}
    </Button>
  );
}