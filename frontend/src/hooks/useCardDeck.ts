'use client';

import { useEffect, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { preload } from 'react-dom';
import { backUrl, deckSheet, isDeckReady, warmCardDeck } from '@/lib/cardDeck';

export function useCardDeck(deckId?:string) {
  const viewerDeck = useRewards().progress?.equipped.deckId;
  const id = deckId ?? viewerDeck;
  preload(backUrl, { as: 'image' });
  const sheet = deckSheet(id);
  if (sheet) preload(sheet, { as: 'image' });
  const [readySheet, setReadySheet] = useState<string | null>(null);
  useEffect(() => {
    if (!sheet) return;
    let active = true;
    // A slow connection must not cost someone a turn.
    const timeout = window.setTimeout(() => setReadySheet(sheet), 2000);
    void warmCardDeck(id).then(() => {
      window.clearTimeout(timeout);
      if (active) setReadySheet(sheet);
    });
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [id, sheet]);
  return readySheet === sheet || isDeckReady(id);
}
