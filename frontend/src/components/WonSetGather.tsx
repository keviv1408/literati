'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import PlayingCard from '@/components/PlayingCard';
import { cardHolders, WON_SET_GATHER_MS } from '@/lib/declarationSeatReveal';
import { getHalfSuitCards, type CardId, type DeclarationReveal } from '@/types/game';
import type { CardRemovalVariant } from '@/types/room';

interface WonSetGatherProps {
  reveal: DeclarationReveal;
  variant: CardRemovalVariant;
}

function _planFlights(layer: HTMLElement, reveal: DeclarationReveal, variant: CardRemovalVariant) {
  const table = layer.closest('.game-table-space')!;
  const origin = layer.getBoundingClientRect();
  const _center = (element: Element) => {
    const box = element.getBoundingClientRect();
    return { x: box.left + box.width / 2 - origin.left, y: box.top + box.height / 2 - origin.top };
  };
  const slot = table.querySelector(`[data-testid="table-book-${reveal.halfSuitId}"]`);
  if (!slot) return [];
  const to = _center(slot);
  const holders = cardHolders(reveal);
  return getHalfSuitCards(reveal.halfSuitId, variant).flatMap((cardId, index) => {
    const seat = table.querySelector(`[data-seat-index][data-player-id="${holders[cardId]}"] .speech-avatar`);
    if (!seat) return [];
    const from = _center(seat);
    const style = {
      '--from-x': `${from.x}px`, '--from-y': `${from.y}px`, '--to-x': `${to.x}px`, '--to-y': `${to.y}px`,
      animationDelay: `${index * 60}ms`,
    } as CSSProperties;
    return [{ cardId, style }];
  });
}

/** Sends each declared card from the seat that held it to the winning team's pile. */
export default function WonSetGather({ reveal, variant }: WonSetGatherProps) {
  const layer = useRef<HTMLDivElement>(null);
  const [flights, setFlights] = useState<{ cardId: CardId; style: CSSProperties }[]>([]);

  useEffect(() => {
    if (!window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const timer = setTimeout(() => {
      if (layer.current) setFlights(_planFlights(layer.current, reveal, variant));
    }, WON_SET_GATHER_MS);
    return () => clearTimeout(timer);
  }, [reveal, variant]);

  return (
    <div ref={layer} className="won-set-gather" aria-hidden="true" data-testid="won-set-gather">
      {flights.map(({ cardId, style }) => (
        <div key={cardId} className="won-set-card" style={style}><PlayingCard cardId={cardId} size="sm" /></div>
      ))}
    </div>
  );
}
