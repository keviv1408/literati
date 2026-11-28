'use client';

import { useEffect, useEffectEvent, useState } from 'react';
import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { getPlayerSeatElement } from '@/hooks/useAskResultAnimations';
import { cardLabel, type AskResultPayload, type DeclarationResultPayload, type GamePlayer } from '@/types/game';
import { hashString } from '@/utils/avatar';

export const REACTION_BUBBLE_MS = 1200;
const DENIED_REPLY_MS = 1000;
const GIVEN_LINES = [
  'ggwp. All yours.',
  'How did you know?',
  'Can I pay in snacks?',
  'Fine. Take good care of it.',
  'You got me. Here you go.',
  'Is my hand face up?',
  'I want visitation rights.',
  'There goes my whole plan.',
  'Do I get a receipt?',
];
const DENIED_LINES = [
  'Wrong number, bestie.',
  'Go fish. Wait, wrong game.',
  'Check my sleeves too?',
  'Nope. Love the confidence.',
  'My lawyer says no.',
  'Fresh out of those.',
  'All vibes, no cards.',
  'All that suspense for a nope.',
  'Got any other theories?',
];
const DECLARED_LINES = ['Declared! 🎉', 'Nailed it 🎯', 'Called it 🙌', 'Half-suit secured 🔥'];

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
  return `You can ask ${other.displayName} too, y’know.`;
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
    return ask.success ? `Yes, ${cardLabel(ask.cardId)}. ${line}` : `No ${cardLabel(ask.cardId)}. ${line}`;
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
