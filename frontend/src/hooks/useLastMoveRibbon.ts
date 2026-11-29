'use client';

import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { TableAsk } from '@/hooks/useAskResultAnimations';
import { advanceAskMoveBatch, buildAskMoveSummaryMessage, formatNaturalList, type AskMoveBatch } from '@/lib/askMoveSummary';
import { cardLabel, type AskResultPayload, type GamePlayer } from '@/types/game';

interface RibbonOptions {
  lastAsk: AskResultPayload | null;
  pendingAsk?: AskResultPayload | null;
  question?: TableAsk;
  reply: AskResultPayload | null;
  savedMove?: string | null;
  players: GamePlayer[];
  onReply?: (success: boolean) => void;
}

export function useLastMoveRibbon({ lastAsk, pendingAsk, question, reply, savedMove, players, onReply }: RibbonOptions) {
  const [message, setMessage] = useState<string | null>(savedMove ?? null);
  const batch = useRef<AskMoveBatch | null>(null);
  const shown = useRef<AskResultPayload | null>(null);
  const playerName = (id: string) => players.find(player => player.playerId === id)?.displayName ?? 'Player';
  const present = useEffectEvent((ask: AskResultPayload) => {
    if (shown.current === ask) return;
    shown.current = ask;
    batch.current = advanceAskMoveBatch(ask.animation?.checkMs ? null : batch.current, ask);
    setMessage(buildAskMoveSummaryMessage(batch.current, ask, playerName(ask.askerId), playerName(ask.targetId)) ?? ask.lastMove);
    if (ask === reply && !document.hidden) onReply?.(ask.success);
  });
  const restore = useEffectEvent(() => {
    shown.current = null;
    batch.current = null;
    setMessage(savedMove ?? null);
  });

  useLayoutEffect(() => {
    if (!lastAsk) restore();
    else if (reply) present(reply);
    // A hidden or reconnected table catches up without replaying missed sounds.
    else if (!pendingAsk) present(lastAsk);
  }, [lastAsk, pendingAsk, reply, savedMove]);

  if (!question) return message;
  const cards = formatNaturalList(question.cards.map(cardLabel));
  return `${playerName(question.askerId)} asked ${playerName(question.targetId)} for ${cards} - ?`;
}
