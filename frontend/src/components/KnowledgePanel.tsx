'use client';
import { i18n, t } from '@/lib/i18n';

import { useEffect, useRef, useState } from 'react';
import { buildKnowledge } from '@/lib/knowledge';
import { cardLabel, getHalfSuitCards, halfSuitLabel } from '@/types/game';
import type { AskRecord, CardId, GamePlayer, HalfSuitId, GameInitPayload } from '@/types/game';

interface KnowledgePanelProps {
  players: GamePlayer[];
  myPlayerId: string | null;
  myHand: CardId[];
  askHistory: AskRecord[];
  declaredSuits: HalfSuitId[];
  variant: GameInitPayload['variant'];
  selectedSuit: HalfSuitId;
}

export default function KnowledgePanel({
  players, myPlayerId, myHand, askHistory, declaredSuits, variant, selectedSuit: suit,
}: KnowledgePanelProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  if (declaredSuits.includes(suit)) return null;
  const knowledge = open ? buildKnowledge(askHistory, declaredSuits, variant) : {};
  const others = players.filter(player => player.playerId !== myPlayerId);
  const askers = others.filter(p => knowledge[p.playerId]?.halfSuits.includes(suit));
  return (
    <div ref={root} data-memory-hints className="shrink-0">
      <button type="button" ref={trigger} aria-expanded={open} aria-controls={open ? 'memory-hints' : undefined}
        onClick={() => setOpen(!open)}
        className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-sage/50 px-2 text-sm font-semibold text-paper hover:bg-sage/15">
        <span aria-hidden="true">ⓘ</span> {t('knowledge.KnowledgePanel.hints')}</button>
      {open && (
        <section id="memory-hints" aria-label={t('knowledge.KnowledgePanel.memoryHints')}
          className="absolute bottom-full right-2 z-30 mb-1 max-h-[45dvh] w-[calc(100%_-_1rem)] max-w-[21rem] overflow-y-auto rounded-xl border border-sage/50 bg-felt-panel p-3 text-sm text-paper shadow-xl">
          <div className="flex items-center justify-between gap-3">
            <strong>{halfSuitLabel(suit)}</strong>
            <button type="button" aria-label={t('knowledge.KnowledgePanel.closeHints')} className="size-10 rounded-lg text-lg text-paper-muted"
              onClick={() => { setOpen(false); trigger.current?.focus(); }}>×</button>
          </div>
          <dl className="mt-1 divide-y divide-sage/20">
            {getHalfSuitCards(suit, variant).map(card => {
              const holder = others.find(p => knowledge[p.playerId]?.has.includes(card));
              const missing = others.filter(p => knowledge[p.playerId]?.lacks.includes(card));
              const held = myHand.includes(card);
              let clue = t('game.labels.noClueYet');
              if (held) clue = t('game.labels.inYourHand');
              else if (holder) clue = t('knowledge.holder', { name: holder.displayName });
              else if (missing.length) clue = t('knowledge.ruledOut', { names: new Intl.ListFormat(i18n.resolvedLanguage ?? 'en', { type: 'unit' }).format(missing.map(p => p.displayName)) });
              return (
                <div key={card} className="flex items-baseline gap-3 py-1.5">
                  <dt className={`w-10 shrink-0 rounded bg-stone-100 text-center font-bold ${/[hd]$/.test(card) ? 'text-red-800' : 'text-slate-900'}`}>{cardLabel(card)}</dt>
                  <dd className={held || holder ? 'text-paper' : 'text-paper-muted'}>{clue}</dd>
                </div>
              );
            })}
          </dl>
          {askers.length > 0 && <p className="mt-2 border-t border-sage/30 pt-2 text-xs text-paper-muted">
            {t('knowledge.askedEarlier', { names: new Intl.ListFormat(i18n.resolvedLanguage ?? 'en', { type: 'unit' }).format(askers.map(p => p.displayName)) })}
          </p>}
        </section>
      )}
    </div>
  );
}
