import { getHalfSuitCards, type CardId, type DeclarationReveal } from '@/types/game';
import type { CardRemovalVariant } from '@/types/room';

export interface DeclarationSeatRevealCard {
  cardId: CardId;
  isWrong: boolean;
  claimedByName: string | null;
}

export const DECLARATION_REVEAL_MS = 7_000;

export function compareDeclaration(reveal: DeclarationReveal, variant: CardRemovalVariant) {
  const cards = getHalfSuitCards(reveal.halfSuitId, variant);
  const holders = reveal.type === 'declarationFailed' ? reveal.actualHolders : reveal.assignment;
  const missed = [];
  const correctByHolder = new Map<string, CardId[]>();
  let correct = 0;

  for (const card of cards) {
    const claimed = reveal.assignment[card];
    const holder = holders[card];
    if (holder && claimed === holder) {
      const group = correctByHolder.get(holder);
      if (group) group.push(card);
      else correctByHolder.set(holder, [card]);
      correct++;
    } else {
      missed.push({ card, claimed, holder });
    }
  }

  return { correct, total: cards.length, missed, correctByHolder };
}
