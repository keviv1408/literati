'use client';

import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { TableAsk } from '@/hooks/useAskResultAnimations';
import { advanceAskMoveBatch, buildAskMoveSummary, type AskMoveBatch } from '@/lib/askMoveSummary';
import type { AskResultPayload, DeclarationResultPayload, GamePlayer, MovePresentation, PublicMove } from '@/types/game';

interface RibbonOptions {
  lastAsk: AskResultPayload | null;
  pendingAsk?: AskResultPayload | null;
  question?: TableAsk;
  reply: AskResultPayload | null;
  savedMove?: string | null;
  savedDetails?: PublicMove | null;
  declaration?: DeclarationResultPayload | null;
  players: GamePlayer[];
  onReply?: (success: boolean) => void;
}

export function useLastMoveRibbon({ lastAsk, pendingAsk, question, reply, savedMove, savedDetails, declaration, onReply }: RibbonOptions) {
  const [message, setMessage] = useState<MovePresentation | null>(savedDetails ?? savedMove ?? null);
  const batch = useRef<AskMoveBatch | null>(null);
  const shown = useRef<AskResultPayload | null>(null);
  const present = useEffectEvent((ask: AskResultPayload) => {
    if (shown.current === ask) return;
    shown.current = ask;
    batch.current = advanceAskMoveBatch(ask.animation?.checkMs ? null : batch.current, ask);
    setMessage(buildAskMoveSummary(batch.current, ask));
    if (ask === reply && !document.hidden) onReply?.(ask.success);
  });
  const restore = useEffectEvent(() => {
    shown.current = null;
    batch.current = null;
    setMessage(declaration
      ? { type: 'declaration', declarerId: declaration.declarerId, halfSuitId: declaration.halfSuitId,
          correct: declaration.correct, winningTeam: declaration.winningTeam, timedOut: declaration.timedOut }
      : savedDetails ?? savedMove ?? null);
  });

  useLayoutEffect(() => {
    if (!lastAsk) restore();
    else if (reply) present(reply);
    // A hidden or reconnected table catches up without replaying missed sounds.
    else if (!pendingAsk) present(lastAsk);
  }, [lastAsk, pendingAsk, reply, savedMove, savedDetails, declaration]);

  if (!question) return message;
  return {
    type: 'ask_summary' as const,
    askerId: question.askerId,
    targetId: question.targetId,
    requestedCardIds: question.cards,
    successfulCardIds: [],
    deniedCardIds: [],
    pending: true,
    inProgress: false,
  };
}
