'use client';
import { i18n, t } from '@/lib/i18n';

import Translate from '@/components/Translate';

import { useId, useState } from 'react';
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
  const handId = useId();
  const [pressedSuit, setPressedSuit] = useState<HalfSuitId | null>(null);
  if (!hand.length) {
    return <p className="py-3 text-center text-xs text-slate-400" data-testid="card-hand-empty">{t('cards.HalfSuitHand.noCardsInHand')}</p>;
  }

  const held = new Set(hand);
  return (
    <div className="overflow-x-auto" role="group" aria-label={t('cards.handLabel', { count: hand.length })} data-testid="card-hand">
      <div className="mx-auto flex w-max gap-2 px-3 pb-2 pt-3 sm:gap-3">
        {(['h', 'c', 'd', 's'] as const).map(suit => (['low', 'high'] as const).map(tier => {
          const id = `${tier}_${suit}`;
          const descriptionId = `${handId}-${id}`;
          const cards = getHalfSuitCards(id, variant).filter(card => held.has(card));
          if (!cards.length) return null;
          const enabled = !!onSelect && (!available || available.includes(id));
          const red = suit === 'h' || suit === 'd';
          return (
            <div key={id} className="hand-half-suit">
              <div className="hand-half-suit-surface">
                <span className={`mx-auto mb-1 flex w-fit items-center gap-1 rounded px-1.5 text-xs font-semibold ${red ? 'bg-rose-100 text-red-800' : 'bg-slate-200 text-slate-950'}`}>
                  <Translate i18nKey="cards.compactHalfSuit" values={{ tier: t(tier === 'low' ? 'game.labels.low' : 'game.labels.high'), symbol: SUIT_SYMBOLS[suit] }} components={{ suit: <span /> }} />
                </span>
                <div className="hand-half-suit-stack">
                  {cards.map(card => (
                    <div key={card} className="relative -ml-10 first:ml-0 sm:-ml-7" data-testid={`card-wrapper-${card}`}>
                      {card === newlyArrivedCardId
                        ? <CardFlipWrapper cardId={card} size="xl" cardClassName="max-sm:w-16 max-sm:h-24" />
                        : <PlayingCard cardId={card} size="xl" className="max-sm:w-16 max-sm:h-24" />}
                    </div>
                  ))}
                </div>
              </div>
              <span id={descriptionId} hidden>{new Intl.ListFormat(i18n.resolvedLanguage ?? 'en', { type: 'unit' }).format(cards.map(cardLabel))}</span>
              <button type="button" className="absolute inset-0 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-200" disabled={!enabled}
                aria-label={halfSuitLabel(id)} aria-describedby={descriptionId}
                data-pressed={pressedSuit === id || undefined}
                onPointerDown={event => { if (event.pointerType === 'touch') setPressedSuit(id); }}
                onLostPointerCapture={() => setPressedSuit(null)}
                onClick={() => onSelect?.(id)} />
            </div>
          );
        }))}
      </div>
    </div>
  );
}
