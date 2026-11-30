'use client';

import React from 'react';
import { DragOverlay, useDndContext, useDraggable, useDroppable } from '@dnd-kit/core';
import { t } from '@/lib/i18n';
import { cardLabel, halfSuitLabel } from '@/types/game';
import type { CardId, HalfSuitId } from '@/types/game';
import type { DeclarationTimerPayload } from '@/hooks/useGameSocket';
import PlayingCard from './PlayingCard';
import DeclarationTimerBar from './DeclarationTimerBar';

export function DeclareDragOverlay() {
  const { active } = useDndContext();
  const cardId = active?.data.current?.cardId;
  return (
    <div className="declare-drag-layer" aria-hidden="true">
      <DragOverlay dropAnimation={null}>
        {cardId && <PlayingCard cardId={cardId} size="md" className="rotate-3 shadow-xl" />}
      </DragOverlay>
    </div>
  );
}

export function DeclareDraggableCard({
  cardId,
  isSelected,
  onTap,
  size = 'md',
  disabled = false,
  label,
  seatChip = false,
}: {
  cardId: CardId;
  isSelected: boolean;
  onTap: () => void;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  disabled?: boolean;
  label?: string;
  seatChip?: boolean;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `${seatChip ? 'seat' : 'declare'}-${cardId}`,
    data: { cardId },
    attributes: { roleDescription: t('declarations.drag.role') },
    disabled,
  });

  return (
    <button
      ref={setNodeRef}
      type="button"
      {...attributes}
      {...listeners}
      disabled={disabled}
      aria-pressed={isSelected}
      className={seatChip ? 'declare-chip' : 'declare-card'}
      data-red={/[hd]$/.test(cardId) || undefined}
      data-dragging={isDragging || undefined}
      onClick={event => {
        event.stopPropagation();
        onTap();
      }}
      aria-label={label ?? t(isSelected ? 'declarations.dragInlineSelected' : 'declarations.dragInline', { card: cardLabel(cardId) })}
      data-testid="declare-draggable-card"
      data-card-id={cardId}
    >
      {seatChip ? cardLabel(cardId) : <PlayingCard cardId={cardId} size={size} />}
    </button>
  );
}

export function DeclareDropSeat({
  playerId,
  name,
  assignedCards,
  children,
  hasSelectedCard,
  onTapZone,
  onRemoveCard,
  isMe,
  isOpponent,
  disabled,
}: {
  playerId: string;
  name: string;
  assignedCards: CardId[];
  children: React.ReactNode;
  hasSelectedCard: boolean;
  onTapZone: () => void;
  onRemoveCard: (cardId: CardId) => void;
  isMe: boolean;
  isOpponent: boolean;
  disabled: boolean;
}) {
  const canAssign = !isMe && !isOpponent && !disabled;
  // Register every seat so a near miss cannot land on the wrong team.
  const { setNodeRef, isOver } = useDroppable({ id: playerId, data: { name, canAssign } });
  if (isOpponent) return <div ref={setNodeRef}>{children}</div>;

  return (
    <div
      ref={setNodeRef}
      className="declare-seat"
      data-self={isMe || undefined}
      data-eligible={canAssign || undefined}
      data-over={isOver || undefined}
      onClick={canAssign && hasSelectedCard ? onTapZone : undefined}
      aria-disabled={!canAssign}
      data-testid="declare-drop-seat"
      data-player-id={playerId}
    >
      <div className="declare-seat-face">
        {children}
        {canAssign && hasSelectedCard && (
          <button
            type="button"
            className="declare-seat-target"
            aria-label={t('declarations.assignLabel', { name })}
          />
        )}
        {canAssign && (
          <span className="declare-drop-label" aria-hidden="true">
            {t('declarations.dropOn', { name })}
          </span>
        )}
      </div>
      {assignedCards.length > 0 && (
        <div className="seat-assignment-cards" aria-label={t('declarations.assignedLabel', { name })} role="group">
          {assignedCards.map(cardId => isMe ? (
            <span key={cardId} className="declare-chip" data-red={/[hd]$/.test(cardId) || undefined}
              role="img" aria-label={t('declarations.fixedCard', { card: cardLabel(cardId) })}>
              {cardLabel(cardId)}
            </span>
          ) : (
            <DeclareDraggableCard key={cardId} cardId={cardId} seatChip isSelected={false} disabled={disabled}
              label={t('declarations.unassignLabel', { card: cardLabel(cardId), name })}
              onTap={() => onRemoveCard(cardId)} />
          ))}
        </div>
      )}
    </div>
  );
}

// ── DeclareCardPool ───────────────────────────────────────────────────────────

/**
 * Floating pool of unassigned half-suit cards shown in the center of the table.
 * Each card is draggable to a teammate seat or tappable for tap-to-assign.
 */
export function DeclareCardPool({
  halfSuitId,
  unassignedCards,
  selectedCard,
  onTapCard,
  totalCards,
  assignedCount,
  declarationTimer,
  onTimerExpiry,
}: {
  halfSuitId: HalfSuitId;
  unassignedCards: CardId[];
  selectedCard: CardId | null;
  onTapCard: (cardId: CardId) => void;
  totalCards: number;
  assignedCount: number;
  declarationTimer?: DeclarationTimerPayload | null;
  onTimerExpiry: () => void;
}) {
  const isComplete = assignedCount === totalCards;

  return (
    <div
      className="w-full flex flex-col items-center gap-2"
      role="region"
      aria-label={t('declarations.declaringLabel', { halfSuit: halfSuitLabel(halfSuitId) })}
      data-testid="declare-card-pool"
    >
      {/* Header */}
      <div className="flex items-center gap-2">
        <span className="text-sm font-semibold text-violet-300">
          {halfSuitLabel(halfSuitId)}
        </span>
        <span className="text-xs text-slate-500">
          {t('declarations.assignmentCount', { assigned: assignedCount, total: totalCards })}</span>
      </div>

      {declarationTimer && (
        <DeclarationTimerBar
          expiresAt={declarationTimer.expiresAt}
          durationMs={declarationTimer.durationMs}
          onExpiry={onTimerExpiry}
          className="w-full max-w-xs"
        />
      )}

      {/* Unassigned cards */}
      {unassignedCards.length > 0 ? (
        <div className="flex flex-wrap gap-2 justify-center">
          {unassignedCards.map((cardId) => (
            <DeclareDraggableCard
              key={cardId}
              cardId={cardId}
              isSelected={selectedCard === cardId}
              onTap={() => onTapCard(cardId)}
            />
          ))}
        </div>
      ) : isComplete ? (
        <p className="text-xs text-emerald-400 animate-pulse">
          {t('declarations.InlineDeclare.allCardsAssignedReadyToDeclare')}</p>
      ) : null}

      {unassignedCards.length > 0 && (
        <p className="text-[0.65rem] text-slate-500">
          {selectedCard
            ? t('game.labels.tapATeammateSeatToAssignTheSelectedCard')
            : t('game.labels.dragCardsToTeammateSeatsAboveOrTapACardThenTapASeat')}
        </p>
      )}
    </div>
  );
}

// ── DeclareActionBar ──────────────────────────────────────────────────────────

/**
 * Floating action bar with Cancel and Confirm buttons during inline declare.
 * Positioned fixed at bottom of screen above the card hand.
 */
export function DeclareActionBar({
  isComplete,
  isLoading,
  hasSuitSelected,
  onBack,
  onCancel,
  onConfirm,
}: {
  isComplete: boolean;
  isLoading: boolean;
  hasSuitSelected: boolean;
  onBack: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      className="flex items-center justify-center gap-3"
      data-testid="declare-action-bar"
    >
      {hasSuitSelected && (
        <button
          onClick={onBack}
          disabled={isLoading}
          className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 transition-colors disabled:opacity-50"
          data-testid="declare-back-btn"
        >
          {t('declarations.InlineDeclare.back')}</button>
      )}
      <button
        onClick={onCancel}
        disabled={isLoading}
        className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 transition-colors disabled:opacity-50"
        data-testid="declare-cancel-btn"
      >
        {t('declarations.InlineDeclare.cancelDeclaration')}</button>
      {hasSuitSelected && (
        <button
          onClick={onConfirm}
          disabled={!isComplete || isLoading}
          className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          data-testid="declare-confirm-btn"
        >
          {isLoading ? t('game.labels.declaring') : t('game.labels.confirmDeclaration')}
        </button>
      )}
    </div>
  );
}
