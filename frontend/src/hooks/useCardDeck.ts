'use client';

import { useEffect, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { preload } from 'react-dom';
import { backUrl, deckSheet, isDeckReady, warmCardDeck } from '@/lib/cardDeck';

export function useCardDeck(deckId?:string) {
  const viewerDeck = useRewards().progress?.equipped.deckId;
  const id = deckId ?? viewerDeck;
  preload(backUrl, { as: 'image' });
  preload(deckSheet(id), { as: 'image' });
  const [canShowCards, setCanShowCards] = useState(() => isDeckReady(id));
  useEffect(() => {
    let active = true;
    setCanShowCards(isDeckReady(id));
    // A slow connection must not cost someone a turn.
    const timeout = window.setTimeout(() => setCanShowCards(true), 2000);
    void warmCardDeck(id).then(() => {
      window.clearTimeout(timeout);
      if (active) setCanShowCards(true);
    });
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [id]);
  return canShowCards;
}
