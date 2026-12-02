'use client';
import { t } from '@/lib/i18n';

import type { DeclareProgressPayload, GamePlayer } from '@/types/game';

interface DeclarationProgressBannerProps {
  /** The in-progress declaration payload from the server broadcast. */
  progress: DeclareProgressPayload;
  /** All players in the game (used to look up the declarant's display name). */
  players: GamePlayer[];
  /** Optional extra CSS classes. */
  className?: string;
}

export default function DeclarationProgressBanner({
  progress,
  players,
  className = '',
}: DeclarationProgressBannerProps) {
  const declarant = players.find((p) => p.playerId === progress.declarerId);
  const name = declarant?.displayName ?? t('game.labels.someone');

  return (
    <div
      className={[
        'flex items-center gap-3 px-4 py-3',
        'bg-amber-950/80 border border-amber-700/60 rounded-xl',
        'backdrop-blur-sm shadow-lg',
        className,
      ].join(' ')}
      role="status"
      aria-live="polite"
      data-testid="declaration-progress-banner"
    >
      <span
        className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-pulse flex-shrink-0"
        aria-hidden="true"
      />

      <span className="text-sm font-semibold text-amber-200">{t('declarations.progress', { name })}</span>
    </div>
  );
}
