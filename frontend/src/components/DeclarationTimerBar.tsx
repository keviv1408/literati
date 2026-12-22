'use client';
import { useCountdown } from '@/hooks/useCountdown';
import { t } from '@/lib/i18n';
import { WARNING_THRESHOLD_S } from './CountdownTimer';

/**
 * DeclarationTimerBar — 60-second countdown specifically for the declaration
 * phase (Step 2 of DeclareModal, card-assignment form).
 *
 * Behaviour:
 * • Renders once a second; the browser animates the bar between renders
 * • Normal state: emerald progress bar (plenty of time)
 * • Warning state (≤ WARNING_THRESHOLD_S seconds): red bar and text
 * • Calls `onExpiry` exactly once when the remaining time reaches 0
 * (the parent uses this to auto-submit the current declaration assignment)
 *
 * visible to the declarant; triggers warning state in the final
 * WARNING_THRESHOLD_S seconds; auto-submits via the onExpiry callback on expiry.
 */

export interface DeclarationTimerBarProps {
  /**
   * Server epoch timestamp (ms) when the declaration phase timer fires.
   * Supplied by the `declaration_timer` WebSocket event.
   */
  expiresAt: number;
  /**
   * Total duration of the declaration phase timer in ms (normally 60 000).
   * Used to compute fill percentage for the progress bar.
   */
  durationMs: number;
  /**
   * Called once when the remaining time reaches zero.
   * The parent DeclareModal should call `handleConfirm()` here to
   * auto-submit the current (potentially partial) card assignment.
   */
  onExpiry?: () => void;
  /** Optional extra Tailwind classes applied to the outer wrapper element. */
  className?: string;
}

export default function DeclarationTimerBar({
  expiresAt,
  durationMs,
  onExpiry,
  className = '',
}: DeclarationTimerBarProps) {
  const { seconds: secs, fillRef, fillStyle } = useCountdown(expiresAt, durationMs, onExpiry);
  const isWarning = secs <= WARNING_THRESHOLD_S;
  const fillColour = isWarning ? 'bg-red-500' : 'bg-emerald-400';
  const labelColour = isWarning ? 'text-red-400' : 'text-emerald-300';
  const secondsColour = isWarning ? 'text-red-400' : 'text-slate-300';

  return (
    <div
      className={`flex flex-col gap-1 ${className}`}
      data-testid="declaration-timer-bar"
    >
      {/* Label row */}
      <div className="flex items-center justify-between text-xs">
        <span
          className={`min-w-0 flex-1 font-semibold tracking-wide ${labelColour}`}
          data-testid="declaration-timer-label"
        >
          {isWarning ? t('game.labels.declareNow') : t('game.labels.declarationTimer')}
        </span>

        <span
          className={`w-[4ch] shrink-0 whitespace-nowrap text-end font-mono font-bold tabular-nums ${secondsColour}`}
          aria-label={t('declarations.timer.remaining', { count: secs })}
          data-testid="declaration-timer-seconds"
        >
          {t('game.timer.secondsShort', { count: secs })}</span>
      </div>

      {/* Progress bar */}
      <div
        className="w-full h-2 bg-slate-700/50 rounded-full overflow-hidden"
        role="progressbar"
        aria-valuenow={secs}
        aria-valuemin={0}
        aria-valuemax={Math.ceil(durationMs / 1000)}
        aria-label={t('declarations.timer.label', { count: secs })}
        data-testid="declaration-timer-progress"
      >
        <div
          ref={fillRef}
          className={`h-full rounded-full ${fillColour}`}
          style={fillStyle}
          data-testid="declaration-timer-fill"
        />
      </div>
    </div>
  );
}
