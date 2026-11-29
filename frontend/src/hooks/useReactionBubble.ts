'use client';
import { t } from '@/lib/i18n';

import { useEffect, useEffectEvent, useState } from 'react';
import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { getPlayerSeatElement } from '@/hooks/useAskResultAnimations';
import { cardLabel, type AskResultPayload, type DeclarationResultPayload, type GamePlayer } from '@/types/game';
import { hashString } from '@/utils/avatar';

export const REACTION_BUBBLE_MS = 1200;
const DENIED_REPLY_MS = 1000;
const GIVEN_LINES = [
  t('asks.reactions.given_lines0'),
  t('asks.reactions.given_lines1'),
  t('asks.reactions.given_lines2'),
  t('asks.reactions.given_lines3'),
  t('asks.reactions.given_lines4'),
  t('asks.reactions.given_lines5'),
  t('asks.reactions.given_lines6'),
  t('asks.reactions.given_lines7'),
  t('asks.reactions.given_lines8'),
];
const DENIED_LINES = [
  t('asks.reactions.denied_lines0'),
  t('asks.reactions.denied_lines1'),
  t('asks.reactions.denied_lines2'),
  t('asks.reactions.denied_lines3'),
  t('asks.reactions.denied_lines4'),
  t('asks.reactions.denied_lines5'),
  t('asks.reactions.denied_lines6'),
  t('asks.reactions.denied_lines7'),
  t('asks.reactions.denied_lines8'),
];
const DECLARED_LINES = [t('asks.reactions.declared_lines0'), t('asks.reactions.declared_lines1'), t('asks.reactions.declared_lines2'), t('asks.reactions.declared_lines3')];

// Keyed on the event so every client shows the same line.
function pickLine(lines: readonly string[], key: string): string {
  return lines[hashString(key) % lines.length];
}

function _askReply(move: AskResultPayload, players: readonly GamePlayer[]): string {
  const lines = move.success ? GIVEN_LINES : DENIED_LINES;
  const key = `${move.askerId}|${move.targetId}|${move.cardId}`;
  const line = lines[hashString(key) % (lines.length + 1)];
  if (line) return line;

  const asker = players.find(player => player.playerId === move.askerId);
  const alternatives = players.filter(player =>
    asker && player.teamId !== asker.teamId && player.playerId !== move.targetId &&
    player.cardCount > 0 && !player.isEliminated,
  ).sort((a, b) => a.seatIndex - b.seatIndex);
  if (!alternatives.length) return pickLine(lines, key);
  const other = alternatives[hashString(key) % alternatives.length];
  return t('asks.reactions.otherPlayer', { name: other.displayName });
}

export function useReactionBubble(
  reactionAsk: AskResultPayload | null,
  lastDeclareResult: DeclarationResultPayload | null,
  players: readonly GamePlayer[],
): AskSpeechBubbleState | null {
  const move = reactionAsk ?? lastDeclareResult;
  const askReply = useEffectEvent((ask: AskResultPayload) => {
    const line = _askReply(ask, players);
    if ((ask.batchCardIds?.length ?? 0) < 2) return line;
    return ask.success ? t('asks.reactions.batchYes', { card: cardLabel(ask.cardId), line }) : t('asks.reactions.batchNo', { card: cardLabel(ask.cardId), line });
  });
  const [shown, setShown] = useState<{ move: typeof move; bubble: AskSpeechBubbleState } | null>(null);

  useEffect(() => {
    if (!move) return;
    const isAsk = move.type === 'ask_result';
    if (!isAsk && (!move.correct || move.timedOut)) return;
    const playerId = isAsk ? move.targetId : move.declarerId;
    const duration = isAsk && !move.success ? DENIED_REPLY_MS : REACTION_BUBBLE_MS;
    const showTimer = setTimeout(() => {
      const seat = getPlayerSeatElement(playerId);
      if (!seat) return;
      const bubble: AskSpeechBubbleState = isAsk
        ? { seat, variant: move.success ? 'given' : 'denied', text: askReply(move) }
        : { seat, variant: 'declared', text: pickLine(DECLARED_LINES, `${playerId}|${move.halfSuitId}`) };
      setShown({ move, bubble });
    }, 0);
    const hideTimer = setTimeout(() => setShown(null), duration);
    return () => {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
    };
  }, [move]);

  return shown && shown.move === move ? shown.bubble : null;
}
