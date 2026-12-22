'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { useDndContext } from '@dnd-kit/core';
import Translate from '@/components/Translate';
import { t } from '@/lib/i18n';
import { cardLabel, halfSuitLabel } from '@/types/game';
import type { CardId, GamePlayer, HalfSuitId } from '@/types/game';
import { DeclareDraggableCard } from './InlineDeclare';
import PlayingCard from './PlayingCard';
import DeclarationTimerBar from './DeclarationTimerBar';

/** The menu and its dialogs lie over the table: a tap or key that closes them is not meant for the tray. */
export const OPEN_MENU = '.player-header [aria-expanded="true"], .player-header dialog[open]';

interface InlineDeclareTrayProps {
  halfSuitId: HalfSuitId;
  cards: CardId[];
  assignment: Record<CardId, string>;
  players: GamePlayer[];
  myPlayerId: string;
  selectedCard: CardId | null;
  onTapCard: (cardId: CardId) => void;
  /** The live server deadline for this turn: the declaration clock once granted, else the turn clock. */
  timer?: { expiresAt: number; durationMs: number } | null;
  isLoading: boolean;
  disabled?: boolean;
  hints?: ReactNode;
  instruction?: string;
  onConfirm: () => void;
  onCancel: (byKeyboard: boolean) => void;
}

export default function InlineDeclareTray({
  halfSuitId, cards, assignment, players, myPlayerId, selectedCard, onTapCard,
  timer, isLoading, disabled, hints, instruction, onConfirm, onCancel,
}: InlineDeclareTrayProps) {
  const { active, over } = useDndContext();
  const tray = useRef<HTMLElement>(null);
  const pressKeepsTray = useRef(false);
  useEffect(() => {
    function _pointerDown(event: PointerEvent) {
      pressKeepsTray.current = !!document.querySelector(OPEN_MENU)
        || (event.target instanceof Element && !!event.target.closest('button.declare-card, button.declare-chip'));
    }
    function _outsideClick(event: MouseEvent) {
      if (isLoading || disabled) return;
      const target = event.target;
      if (!(target instanceof Element) || tray.current?.contains(target)) return;
      // Releasing a dragged card over the table can generate a click there.
      if (event.detail > 0 && pressKeepsTray.current) return;
      // The seats are where the cards go, so a second or mistaken tap there must not throw the draft away.
      if (target.closest('.game-table-seat, .player-header')) return;
      onCancel(false);
    }
    function _escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || document.querySelector(OPEN_MENU)
        || tray.current?.querySelector('[data-memory-hints] [aria-expanded="true"]')) return;
      event.preventDefault();
      // The key only drops a card that is being dragged, and a sent declaration has to wait for its answer.
      if (!active && !isLoading) onCancel(true);
    }
    document.addEventListener('pointerdown', _pointerDown, true);
    document.addEventListener('click', _outsideClick, true);
    // Capture: the hints and the menu are still marked open here, whichever listener was added first.
    document.addEventListener('keydown', _escape, true);
    return () => {
      document.removeEventListener('pointerdown', _pointerDown, true);
      document.removeEventListener('click', _outsideClick, true);
      document.removeEventListener('keydown', _escape, true);
    };
  }, [active, isLoading, disabled, onCancel]);

  const draggedCard = active?.data.current?.cardId;
  const targetName = over?.data.current?.name;
  const count = cards.filter(card => assignment[card]).length;
  const isComplete = count === cards.length && count > 0;
  let prompt = instruction ?? t(isComplete ? 'game.labels.oneWrongCard' : 'game.labels.dragOrTapACardToAssign');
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
        {timer && (
          <DeclarationTimerBar className="declare-countdown" expiresAt={timer.expiresAt} durationMs={timer.durationMs} />
        )}
        {hints}
      </div>
      <div className="declare-card-row">
        {cards.map(cardId => {
          const ownerId = assignment[cardId];
          const fixed = ownerId === myPlayerId;
          const owner = fixed ? t('declarations.DeclareModal.you') : players.find(player => player.playerId === ownerId)?.displayName;
          const inTransit = draggedCard === cardId;
          const caption = inTransit ? t('declarations.inTransit') : owner;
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
              <span className="declare-owner" title={caption}>
                {caption ?? <span className="sr-only">{t('declarations.unassigned')}</span>}
              </span>
            </div>
          );
        })}
      </div>
      <div className="declare-actions">
        <div className="declare-instruction">
          <p role="status" data-testid="declare-card-prompt">{prompt}</p>
          <p className="text-slate-400">
            <Translate i18nKey="declarations.tapOutsideToCancel" components={{ keyboard: <span className="keyboard-hint" /> }} />
          </p>
        </div>
        <button type="button" className="declare-action declare-confirm" onClick={onConfirm}
          disabled={!isComplete || isLoading || disabled} data-testid="inline-declare-confirm">
          {t(isLoading ? 'declarations.declaringDots' : 'game.labels.confirm')}
        </button>
      </div>
    </section>
  );
}
