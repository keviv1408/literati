'use client';
import { t } from '@/lib/i18n';

import PlayingCard from './PlayingCard';
import {
  allHalfSuitIds,
  cardLabel,
  getCardHalfSuit,
  getHalfSuitCards,
  halfSuitLabel,
} from '@/types/game';
import type { CardId, DeclaredSuit, HalfSuitId } from '@/types/game';

interface InlineAskTrayProps {
  myHand: CardId[];
  variant: 'remove_2s' | 'remove_7s' | 'remove_8s';
  halfSuitId: HalfSuitId;
  selectedCardIds: CardId[];
  onToggleCard: (cardId: CardId) => void;
  isLoading?: boolean;
}

function getAvailableHalfSuits(
  myHand: CardId[],
  declaredSuits: DeclaredSuit[],
  variant: InlineAskTrayProps['variant'],
): HalfSuitId[] {
  const declaredIds = new Set(declaredSuits.map((ds) => ds.halfSuitId));
  const heldHalfSuits = new Set<HalfSuitId>();

  for (const cardId of myHand) {
    const halfSuitId = getCardHalfSuit(cardId, variant);
    if (halfSuitId && !declaredIds.has(halfSuitId)) {
      heldHalfSuits.add(halfSuitId);
    }
  }

  return allHalfSuitIds().filter((id) => heldHalfSuits.has(id));
}

export function countAskableCardsInHalfSuit(
  myHand: CardId[],
  halfSuitId: HalfSuitId,
  variant: InlineAskTrayProps['variant'],
): number {
  const myHandSet = new Set(myHand);
  return getHalfSuitCards(halfSuitId, variant).filter((cardId) => !myHandSet.has(cardId)).length;
}

export function getAvailableAskHalfSuits(
  myHand: CardId[],
  declaredSuits: DeclaredSuit[],
  variant: InlineAskTrayProps['variant'],
): HalfSuitId[] {
  return getAvailableHalfSuits(myHand, declaredSuits, variant).filter(
    (halfSuitId) => countAskableCardsInHalfSuit(myHand, halfSuitId, variant) > 0,
  );
}

export default function InlineAskTray({
  myHand,
  variant,
  halfSuitId,
  selectedCardIds,
  onToggleCard,
  isLoading = false,
}: InlineAskTrayProps) {
  const myHandSet = new Set(myHand);
  const selectedCardSet = new Set(selectedCardIds);
  const cards = getHalfSuitCards(halfSuitId, variant);

  return (
    <div
      className="action-tray"
      role="region"
      aria-label={t('asks.InlineAskTray.askForACard')}
      aria-describedby="inline-ask-tray-hint"
      data-testid="inline-ask-tray"
    >
      <p id="inline-ask-tray-hint" className="sr-only">{t('asks.InlineAskTray.pickOpponentHint')}</p>
      <div className="tray-card-row ask-card-row">
        {cards.map((cardId) => {
          const inHand = myHandSet.has(cardId);
          const isSelected = selectedCardSet.has(cardId);
          return (
            <button
              key={cardId}
              onClick={() => onToggleCard(cardId)}
              disabled={inHand || isLoading}
              className="tray-card-cell ask-card relative"
              data-testid={`inline-ask-card-${cardId}`}
              aria-label={t(inHand ? 'asks.cardInHand' : isSelected ? 'asks.deselectCard' : 'asks.selectCard', { card: cardLabel(cardId) })}
              aria-pressed={inHand ? undefined : isSelected}
            >
              <PlayingCard cardId={cardId} size="xl" />
              {inHand && <span className="held-card-label">{t('asks.InlineAskTray.inHand')}</span>}
            </button>
          );
        })}
      </div>

      {cards.every(card => myHandSet.has(card)) && (
        <p className="text-sm text-slate-400" data-testid="inline-ask-no-cards">
          {t('asks.allCardsHeld', { halfSuit: halfSuitLabel(halfSuitId) })}
        </p>
      )}
    </div>
  );
}
