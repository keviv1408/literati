'use client';
import { t } from '@/lib/i18n';

import type { CSSProperties } from 'react';
import PlayingCard from '@/components/PlayingCard';
import { WON_SET_GATHER_MS } from '@/lib/declarationSeatReveal';
import tabletopStyles from './BrowserTabletop.module.css';
import {
  halfSuitLabel,
  SUIT_SYMBOLS,
  type DeclaredSuit,
} from '@/types/game';

interface DeclaredBooksTableProps {
  declaredSuits: DeclaredSuit[];
  playerCount: 6 | 8;
  /** The set still on show in the declaration result, whose cards have yet to land here. */
  arrivingId?: string;
}

function representativeCardForHalfSuit(halfSuitId: string): string {
  const [tier, suit] = halfSuitId.split('_');
  return `${tier === 'low' ? 1 : 13}_${suit}`;
}

function halfSuitPip(halfSuitId: string): { symbol: string; isRed: boolean; tier: string } {
  const [tier, suit] = halfSuitId.split('_');
  return {
    symbol: SUIT_SYMBOLS[suit as keyof typeof SUIT_SYMBOLS] ?? '?',
    isRed: suit === 'h' || suit === 'd',
    tier: t(tier === 'high' ? 'cards.highAbbreviation' : 'cards.lowAbbreviation'),
  };
}

function BookZone({
  teamId,
  declaredSuits,
  arrivingId,
}: {
  teamId: 1 | 2;
  declaredSuits: DeclaredSuit[];
  arrivingId?: string;
}) {
  const teamBooks = declaredSuits.filter((declaredSuit) => declaredSuit.teamId === teamId);
  return (
    <div
      className="book-zone"
      data-team={teamId}
      data-testid={`table-books-team${teamId}`}
      aria-label={t('declarations.booksLabel', { team: teamId })}
    >
      <div
        className={`book-team-label font-semibold uppercase tracking-[0.18em] sm:tracking-[0.28em] ${teamId === 2 ? 'top-0 text-violet-200' : 'bottom-0 text-emerald-200'}`}
        aria-hidden="true"
      >
        <span className="sm:hidden">{t('declarations.teamShort', { team: teamId })}</span>
        <span className="hidden sm:inline">{t('declarations.team', { team: teamId })}</span>
      </div>
      <div className="book-row">
        {teamBooks.map((declaredSuit) => {
          const pip = halfSuitPip(declaredSuit.halfSuitId);
          const representativeCard = representativeCardForHalfSuit(declaredSuit.halfSuitId);
          return (
            <div
              key={declaredSuit.halfSuitId}
              className="relative"
              data-arriving={declaredSuit.halfSuitId === arrivingId || undefined}
              style={{ '--gather-at': `${WON_SET_GATHER_MS}ms` } as CSSProperties}
              title={halfSuitLabel(declaredSuit.halfSuitId)}
              data-testid={`table-book-${declaredSuit.halfSuitId}`}
            >
              {/* Mobile: suit pip — fits inside the tiny mobile felt */}
              <div
                className="book-mark sm:hidden flex flex-col items-center justify-center rounded-[3px] bg-white/10 shadow-sm leading-none font-bold"
                aria-hidden="true"
              >
                <span className={pip.isRed ? 'text-[#ff9b96]' : 'text-slate-200'}>{pip.symbol}</span>
                <span className="text-white">{pip.tier}</span>
              </div>

              {/* Desktop: full playing card */}
              <PlayingCard
                cardId={representativeCard}
                size="sm"
                className="hidden sm:block rounded-[6px] shadow-[0_4px_10px_rgba(15,23,42,0.32)]"
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function DeclaredBooksTable({
  declaredSuits,
  playerCount,
  arrivingId,
}: DeclaredBooksTableProps) {
  return (
    <div
      className={`${tabletopStyles.books} absolute inset-0 grid grid-rows-2`}
      data-testid="declared-books-table"
      aria-label={t('declarations.booksTableLabel', { format: playerCount === 6 ? '3v3' : '4v4' })}
    >
      <div
        className={`${tabletopStyles.flatRim} absolute inset-2 sm:inset-3 rounded-[50%] border border-emerald-800/40 sm:border-2 sm:border-emerald-800/50 bg-emerald-900/15 shadow-inner shadow-black/40`}
        aria-hidden="true"
      />
      <div
        className="absolute inset-x-[8%] top-1/2 h-px -translate-y-1/2 bg-white/10"
        aria-hidden="true"
      />

      <BookZone
        teamId={2}
        declaredSuits={declaredSuits}
        arrivingId={arrivingId}
      />
      <BookZone
        teamId={1}
        declaredSuits={declaredSuits}
        arrivingId={arrivingId}
      />
    </div>
  );
}
