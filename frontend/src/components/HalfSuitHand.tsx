'use client';

import { cardLabel, getHalfSuitCards, halfSuitLabel, SUIT_SYMBOLS } from '@/types/game';
import type { CardId, HalfSuitId } from '@/types/game';
import type { CardVariant } from '@/utils/cardSort';
import CardFlipWrapper from './CardFlipWrapper';
import PlayingCard from './PlayingCard';

interface HalfSuitHandProps {
  hand: CardId[];
  variant: CardVariant;
  onSelect?: (id: HalfSuitId) => void;
  available?: HalfSuitId[];
  newlyArrivedCardId?: CardId | null;
}

export default function HalfSuitHand({ hand, variant, available, onSelect, newlyArrivedCardId }: HalfSuitHandProps) {
  if (!hand.length) {
    return <p className="py-3 text-center text-xs text-slate-400" data-testid="card-hand-empty">No cards in hand.</p>;
  }

  const held = new Set(hand);
  return (
    <div className="overflow-x-auto" role="group" aria-label={`Your hand: ${hand.length} card${hand.length === 1 ? '' : 's'}`} data-testid="card-hand">
      <div className="mx-auto flex w-max gap-2 px-1 pb-1 pt-2 sm:gap-3">
        {(['h', 'c', 'd', 's'] as const).map(suit => (['low', 'high'] as const).map(tier => {
          const id = `${tier}_${suit}`;
          const cards = getHalfSuitCards(id, variant).filter(card => held.has(card));
          if (!cards.length) return null;
          const enabled = !!onSelect && (!available || available.includes(id));
          const red = suit === 'h' || suit === 'd';
          return (
            <div key={id} className="hand-half-suit">
              <span className={`mx-auto mb-1 flex w-fit items-center gap-1 rounded px-1.5 text-xs font-semibold ${red ? 'bg-rose-100 text-red-800' : 'bg-slate-200 text-slate-950'}`}>
                {tier === 'low' ? 'Low' : 'High'} <span>{SUIT_SYMBOLS[suit]}</span>
              </span>
              <div className="flex justify-center">
                {cards.map(card => (
                  <div key={card} className="relative -ml-10 first:ml-0 sm:-ml-7" data-testid={`card-wrapper-${card}`}>
                    {card === newlyArrivedCardId
                      ? <CardFlipWrapper cardId={card} size="xl" cardClassName="max-sm:w-16 max-sm:h-24" />
                      : <PlayingCard cardId={card} size="xl" className="max-sm:w-16 max-sm:h-24" />}
                  </div>
                ))}
              </div>
              <button type="button" className="absolute inset-0 rounded-md focus-visible:outline-2 focus-visible:outline-emerald-300" disabled={!enabled}
                aria-label={halfSuitLabel(id)} aria-description={cards.map(cardLabel).join(', ')}
                onClick={() => onSelect?.(id)} />
            </div>
          );
        }))}
      </div>
    </div>
  );
}
