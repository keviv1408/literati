'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { useDndContext } from '@dnd-kit/core';
import { t } from '@/lib/i18n';
import { cardLabel, halfSuitLabel } from '@/types/game';
import type { CardId, GamePlayer, HalfSuitId } from '@/types/game';
import type { DeclarationTimerPayload } from '@/hooks/useGameSocket';
import { DeclareDraggableCard } from './InlineDeclare';
import PlayingCard from './PlayingCard';
import DeclarationTimerBar from './DeclarationTimerBar';

interface InlineDeclareTrayProps {
  halfSuitId: HalfSuitId;
  cards: CardId[];
  assignment: Record<CardId, string>;
  players: GamePlayer[];
  myPlayerId: string;
  selectedCard: CardId | null;
  onTapCard: (cardId: CardId) => void;
  declarationTimer?: DeclarationTimerPayload | null;
  onTimerExpiry: () => void;
  isLoading: boolean;
  disabled?: boolean;
  hints?: ReactNode;
  instruction?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function InlineDeclareTray({
  halfSuitId, cards, assignment, players, myPlayerId, selectedCard, onTapCard,
  declarationTimer, onTimerExpiry, isLoading, disabled, hints, instruction, onConfirm, onCancel,
}: InlineDeclareTrayProps) {
  const { active, over } = useDndContext();
  const tray = useRef<HTMLElement>(null);
  const pressedDraggable = useRef(false);
  useEffect(() => {
    if (isLoading || disabled) return;

    function _pointerDown(event: PointerEvent) {
      pressedDraggable.current = event.target instanceof Element && !!event.target.closest('button.declare-card, button.declare-chip');
    }
    function _outsideClick(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Element) || tray.current?.contains(target)) return;
      // Releasing a dragged card over the table can generate a click there.
      if (event.detail > 0 && pressedDraggable.current) return;
      if (target.closest('button.declare-chip') || (selectedCard && target.closest('.declare-seat:not([data-self])'))) return;
      onCancel();
    }
    function _escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || active || tray.current?.querySelector('[data-memory-hints] [aria-expanded="true"]')) return;
      event.preventDefault();
      onCancel();
    }
    document.addEventListener('pointerdown', _pointerDown, true);
    document.addEventListener('click', _outsideClick, true);
    document.addEventListener('keydown', _escape);
    return () => {
      document.removeEventListener('pointerdown', _pointerDown, true);
      document.removeEventListener('click', _outsideClick, true);
      document.removeEventListener('keydown', _escape);
    };
  }, [active, selectedCard, isLoading, disabled, onCancel]);

  const draggedCard = active?.data.current?.cardId;
  const targetName = over?.data.current?.name;
  const count = cards.filter(card => assignment[card]).length;
  const isComplete = count === cards.length && count > 0;
  let prompt = instruction ?? t(isComplete ? 'game.labels.reviewAndConfirm' : 'game.labels.dragOrTapACardToAssign');
  if (selectedCard) prompt = t('game.labels.tapATeammateToAssign');
  if (draggedCard && targetName) prompt = t('declarations.dropOn', { name: targetName });

  return (
    <section ref={tray} className="action-tray declare-tray"
      aria-label={t('declarations.declaringLabel', { halfSuit: halfSuitLabel(halfSuitId) })}
      data-testid="inline-declare-tray">
      <div className="declare-header">
        <div className="declare-progress">
          <strong>{halfSuitLabel(halfSuitId)}</strong>
          <span>{t('declarations.assignmentCount', { assigned: count, total: cards.length })}</span>
        </div>
        {declarationTimer && (
          <DeclarationTimerBar className="declare-countdown" expiresAt={declarationTimer.expiresAt}
            durationMs={declarationTimer.durationMs} onExpiry={onTimerExpiry} />
        )}
        {hints}
      </div>
      <div className="declare-card-row">
        {cards.map(cardId => {
          const ownerId = assignment[cardId];
          const fixed = ownerId === myPlayerId;
          const owner = fixed ? t('declarations.DeclareModal.you') : players.find(player => player.playerId === ownerId)?.displayName;
          const inTransit = draggedCard === cardId;
          const caption = inTransit ? t('declarations.inTransit') : owner ?? t('declarations.unassigned');
          return (
            <div key={cardId} className="declare-slot" data-owner={ownerId} data-ghost={inTransit || undefined}>
              {fixed ? (
                <div className="declare-card" role="img" aria-label={t('declarations.fixedCard', { card: cardLabel(cardId) })}>
                  <PlayingCard cardId={cardId} size="md" />
                </div>
              ) : (
                <DeclareDraggableCard cardId={cardId} isSelected={selectedCard === cardId}
                  label={owner ? t('declarations.reassignCard', { card: cardLabel(cardId), name: owner }) : undefined}
                  onTap={() => onTapCard(cardId)} disabled={disabled || isLoading} />
              )}
              <span className="declare-owner" title={caption}>{caption}</span>
            </div>
          );
        })}
      </div>
      <div className="declare-actions">
        <div className="declare-instruction">
          <p role="status" data-testid="declare-card-prompt">{prompt}</p>
          <p className="text-slate-400">{t('declarations.tapOutsideToCancel')}</p>
        </div>
        <button type="button" className="declare-action declare-confirm" onClick={onConfirm}
          disabled={!isComplete || isLoading || disabled} data-testid="inline-declare-confirm">
          {t(isLoading ? 'declarations.declaringDots' : 'game.labels.confirm')}
        </button>
      </div>
    </section>
  );
}
