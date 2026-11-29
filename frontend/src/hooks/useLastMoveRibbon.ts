'use client';

import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { advanceAskMoveBatch, buildAskMoveSummaryMessage, type AskMoveBatch } from '@/lib/askMoveSummary';
import type { AskResultPayload, GamePlayer } from '@/types/game';

interface RibbonOptions {
  lastAsk: AskResultPayload | null;
  pendingAsk?: AskResultPayload | null;
  reply: AskResultPayload | null;
  savedMove?: string | null;
  players: GamePlayer[];
  onReply?: (success: boolean) => void;
}

export function useLastMoveRibbon({ lastAsk, pendingAsk, reply, savedMove, players, onReply }: RibbonOptions) {
  const [message, setMessage] = useState<string | null>(savedMove ?? null);
  const batch = useRef<AskMoveBatch | null>(null);
  const shown = useRef<AskResultPayload | null>(null);
  const present = useEffectEvent((ask: AskResultPayload) => {
    if (shown.current === ask) return;
    shown.current = ask;
    batch.current = advanceAskMoveBatch(ask.animation?.checkMs ? null : batch.current, ask);
    const name = (id: string) => players.find(player => player.playerId === id)?.displayName ?? 'Player';
    setMessage(buildAskMoveSummaryMessage(batch.current, ask, name(ask.askerId), name(ask.targetId)) ?? ask.lastMove);
    if (ask === reply && !document.hidden) onReply?.(ask.success);
  });
  const restore = useEffectEvent(() => {
    shown.current = null;
    batch.current = null;
    setMessage(savedMove ?? null);
  });

  useEffect(() => {
    if (!lastAsk) restore();
    else if (reply) present(reply);
    // A hidden or reconnected table catches up without replaying missed sounds.
    else if (!pendingAsk) present(lastAsk);
  }, [lastAsk, pendingAsk, reply, savedMove]);

  return message;
}
