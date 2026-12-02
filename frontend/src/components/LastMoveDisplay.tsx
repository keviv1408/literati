'use client';
import { t } from '@/lib/i18n';

import type { GamePlayer, MovePresentation } from '@/types/game';
import MoveSummaryContent from '@/components/MoveSummaryContent';

interface LastMoveDisplayProps {
  message: MovePresentation | null | undefined;
  players?: GamePlayer[];
  testId?: string;
  // Keep the ribbon’s space so the table stays put when the declaration result closes.
  concealed?: boolean;
}

export default function LastMoveDisplay({
  message,
  players,
  testId = 'last-move-display',
  concealed = false,
}: LastMoveDisplayProps) {
  if (!message) return null;

  return (
    <div
      className="last-move-band relative z-10 flex items-center justify-center px-4 py-3 bg-slate-100/95 border-b border-slate-300/90 text-base sm:text-lg md:text-xl leading-tight text-slate-800 font-medium shadow-sm"
      style={concealed ? { visibility: 'hidden' } : undefined}
      aria-live="polite"
      aria-label={t('game.LastMoveDisplay.lastMove')}
      data-testid={testId}
    >
      <span className="text-center">
        <MoveSummaryContent message={message} players={players} />
      </span>
    </div>
  );
}
