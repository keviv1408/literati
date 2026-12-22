'use client';
import { i18n, t } from '@/lib/i18n';

import Translate from '@/components/Translate';

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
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

const _ALL_VISIBLE = { overflows: false, before: 0, after: 0, fadeStart: false, fadeEnd: false };
/** How far a group may cross the edge before it counts as cut off. */
const _EDGE_SLACK_PX = 12;

function _cutGroups(view: HTMLElement) {
  const edge = view.getBoundingClientRect();
  const boxes = Array.from(view.firstElementChild!.children, group => group.getBoundingClientRect());
  return {
    edge,
    before: boxes.filter(box => box.left < edge.left - _EDGE_SLACK_PX),
    after: boxes.filter(box => box.right > edge.right + _EDGE_SLACK_PX),
  };
}

function _measure(view: HTMLElement): typeof _ALL_VISIBLE {
  const frame = view.parentElement!;
  const row = view.firstElementChild as HTMLElement;
  // A tray hides the hand without unmounting it.
  if (!frame.clientWidth || row.offsetWidth <= frame.clientWidth) return _ALL_VISIBLE;
  const { before, after } = _cutGroups(view);
  return {
    overflows: true,
    before: before.length,
    after: after.length,
    fadeStart: view.scrollLeft > 1,
    fadeEnd: view.scrollLeft + view.clientWidth < view.scrollWidth - 1,
  };
}

function _showMore(view: HTMLElement) {
  const { edge, after } = _cutGroups(view);
  if (after.length) view.scrollBy({ left: after[0].left - edge.left - 2 * _EDGE_SLACK_PX });
  // Stepping back a page would leave groups ahead again, and the button would turn around.
  else view.scrollTo({ left: 0 });
}

export default function HalfSuitHand({ hand, variant, available, onSelect, newlyArrivedCardId }: HalfSuitHandProps) {
  const handId = useId();
  const [pressedSuit, setPressedSuit] = useState<HalfSuitId | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState(_ALL_VISIBLE);
  const isEmpty = !hand.length;

  useLayoutEffect(() => {
    const view = scroller.current;
    if (!view) return;
    const update = () => setEdges(current => {
      const next = _measure(view);
      return JSON.stringify(next) === JSON.stringify(current) ? current : next;
    });
    update();
    view.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    for (const element of [view, view.firstElementChild!]) observer?.observe(element);
    return () => {
      view.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [isEmpty]);

  useEffect(() => {
    const view = scroller.current;
    const group = newlyArrivedCardId
      ? view?.querySelector(`[data-testid="card-wrapper-${newlyArrivedCardId}"]`)?.closest('.hand-half-suit') : null;
    if (!view || !group) return;
    const box = group.getBoundingClientRect();
    const edge = view.getBoundingClientRect();
    // scrollIntoView would also move the page around the hand.
    if (box.left < edge.left) view.scrollBy({ left: box.left - edge.left - 2 * _EDGE_SLACK_PX });
    else if (box.right > edge.right) view.scrollBy({ left: box.right - edge.right + 2 * _EDGE_SLACK_PX });
  }, [newlyArrivedCardId]);

  if (isEmpty) {
    return <p className="py-3 text-center text-xs text-slate-400" data-testid="card-hand-empty">{t('cards.HalfSuitHand.noCardsInHand')}</p>;
  }

  const held = new Set(hand);
  const hiddenCount = edges.after || edges.before;
  return (
    <div className="flex">
      <div ref={scroller} className="hand-scroller" data-fade-start={edges.fadeStart || undefined} data-fade-end={edges.fadeEnd || undefined}
        role="group" aria-label={t('cards.handLabel', { count: hand.length })} data-testid="card-hand">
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
                  aria-label={halfSuitLabel(id)} aria-describedby={descriptionId} data-half-suit={id}
                  data-pressed={pressedSuit === id || undefined}
                  onPointerDown={event => { if (event.pointerType === 'touch') setPressedSuit(id); }}
                  onLostPointerCapture={() => setPressedSuit(null)}
                  onClick={() => onSelect?.(id)} />
              </div>
            );
          }))}
        </div>
      </div>
      {edges.overflows && (
        <button type="button" className="hand-more" data-testid="hand-more" disabled={!hiddenCount}
          aria-label={t('cards.moreHalfSuits', { count: hiddenCount })}
          onClick={() => { if (scroller.current) _showMore(scroller.current); }}>
          <span aria-hidden="true">{edges.after ? `+${hiddenCount} ›` : `‹ +${hiddenCount}`}</span>
        </button>
      )}
    </div>
  );
}
