'use client';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';

import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { DEFAULT_BOT_DELAY_MS, type AskResultPayload, type CardId } from '@/types/game';

export interface CardFlightState {
  askerId: string;
  cardId: CardId;
  durationMs?: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}

export interface AskDeniedCueState {
  askerId: string;
  targetId: string;
  cardId: CardId;
  seat: HTMLElement;
  durationMs: number;
}

export type { AskSpeechBubbleState };

const REPLY_LEAD_MS = 400;
const DENIAL_MS = 1750;

export interface TableAsk {
  askerId: string;
  targetId: string;
  cards: CardId[];
  denied: CardId | null;
  exitMs?: number;
  isBatch?: boolean;
}

interface AskFrame {
  result: AskResultPayload;
  tableAsk: TableAsk;
  question?: { seat: HTMLElement; cards: CardId[] };
  flight?: CardFlightState;
  denial?: AskDeniedCueState;
}

interface UseAskResultAnimationsOptions {
  botDelayMs?: number;
  nextAskAnimation?: AskResultPayload | null;
  finishAskAnimation?: (result: AskResultPayload) => void;
  getAskBubbleCardIds?: (lastAskResult: AskResultPayload) => CardId[] | undefined;
  getPlayerDisplayName?: (playerId: string) => string | undefined;
}

export function getPlayerSeatElement(playerId: string): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>(`.game-table-space [data-player-id="${playerId}"]`);
}

const BOT_ASK_BUBBLE_LEAD_INS = {
  known_holder: ['asks.leadIns.locking_in', 'asks.leadIns.pretty_sure'],
  teammate_signal_followup: ['asks.leadIns.following_clues', 'asks.leadIns.reading_signals'],
  closeout_push: ['asks.leadIns.closing_in', 'asks.leadIns.pressing_now'],
  priority_guess: ['asks.leadIns.highly_likely', 'asks.leadIns.best_guess'],
  signal_probe: ['asks.leadIns.testing_waters', 'asks.leadIns.worth_probing'],
  emergency_guess: ['asks.leadIns.just_guessing', 'asks.leadIns.last_resort'],
} as const;

function _stableHash(input: string): number {
  let hash = 2166136261;

  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 0;
}

function _botAskLeadInKey(result: AskResultPayload): string {
  const narration = result.botAskNarration;
  if (!narration) return '';

  const templateKey = [
    result.askerId,
    result.targetId,
    result.cardId,
    narration.reason,
    narration.sourcePlayerId ?? '',
  ].join('|');

  const leadIns = BOT_ASK_BUBBLE_LEAD_INS[narration.reason];
  return leadIns[_stableHash(templateKey) % leadIns.length];
}

function _localAskTiming(speed: number, continuation: boolean, success: boolean, paced: boolean) {
  const checkMs = continuation ? 0 : Math.max(1000, Math.round(speed / 3));
  const leadMs = Math.min(REPLY_LEAD_MS, Math.max(150, speed - 3000));
  const readMs = speed - 1000;
  const holdFan = paced && !continuation;
  const replyMs = holdFan && success ? readMs - checkMs : leadMs;
  const denialMs = holdFan ? readMs + 440 - checkMs - replyMs : DENIAL_MS;
  return { checkMs, replyMs, motionMs: success ? 2000 : denialMs };
}

export function useAskResultAnimations(
  lastAskResult: AskResultPayload | null,
  options: UseAskResultAnimationsOptions = {},
) {
  useLanguage();
  const readAskContext = useEffectEvent((result: AskResultPayload) => ({
    cards: options.getAskBubbleCardIds?.(result) ?? result.batchCardIds ?? [result.cardId],
    botDelayMs: options.botDelayMs ?? DEFAULT_BOT_DELAY_MS,
  }));
  const { nextAskAnimation, finishAskAnimation } = options;
  const paced = nextAskAnimation !== undefined;
  const result = paced ? nextAskAnimation : lastAskResult;
  const [frame, setFrame] = useState<AskFrame | null>(null);

  useEffect(() => {
    if (!result) return;
    const { cards, botDelayMs } = readAskContext(result);
    let replyTimer: ReturnType<typeof setTimeout>;
    let actionTimer: ReturnType<typeof setTimeout>;
    const raf = requestAnimationFrame(() => {
      const asker = getPlayerSeatElement(result.askerId);
      const target = getPlayerSeatElement(result.targetId);
      const space = target?.closest('.game-table-space');
      if (!asker || !target || !space) {
        finishAskAnimation?.(result);
        return;
      }

      const index = cards.indexOf(result.cardId);
      const remaining = index < 0 ? [result.cardId] : cards.slice(index);
      const tableAsk = {
        askerId: result.askerId, targetId: result.targetId, cards: remaining, denied: null,
        isBatch: cards.length > 1 || (result.batchCardIds?.length ?? 0) > 1,
      };
      const reply: AskFrame = { result, tableAsk: result.success ? tableAsk : {
        ...tableAsk, cards: [result.cardId], denied: result.cardId,
      } };
      // A batch has one question and one answer per attempted card.
      const { checkMs, replyMs, motionMs } = result.animation ?? _localAskTiming(botDelayMs, index > 0, result.success, paced);
      if (checkMs) {
        setFrame({ result, tableAsk, question: { seat: asker, cards } });
        replyTimer = setTimeout(() => setFrame(reply), checkMs);
      } else {
        setFrame(reply);
      }
      actionTimer = setTimeout(() => {
        const { askerId, targetId, cardId } = result;
        if (result.success) {
          const from = target.getBoundingClientRect();
          const to = asker.getBoundingClientRect();
          const bounds = space.getBoundingClientRect();
          setFrame({ result, tableAsk: { ...tableAsk, cards: remaining.slice(1) }, flight: {
            askerId, cardId, durationMs: motionMs,
            fromX: from.left - bounds.left + from.width / 2,
            fromY: from.top - bounds.top + from.height / 2,
            toX: to.left - bounds.left + to.width / 2,
            toY: to.top - bounds.top + to.height / 2,
          } });
        } else {
          setFrame({ ...reply, tableAsk: { ...reply.tableAsk, exitMs: motionMs },
            denial: { askerId, targetId, cardId, seat: target, durationMs: motionMs } });
        }
      }, checkMs + replyMs);
    });
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(replyTimer);
      clearTimeout(actionTimer);
    };
  }, [result, finishAskAnimation, paced]);

  const clearAskAnimation = useCallback(() => {
    if (!result) return;
    setFrame(current => current?.result === result ? null : current);
    finishAskAnimation?.(result);
  }, [result, finishAskAnimation]);

  const active = frame?.result === result ? frame : null;
  let askSpeechBubble: AskSpeechBubbleState | null = null;
  if (active?.question) {
    const targetName = options.getPlayerDisplayName?.(active.result.targetId);
    const { seat, cards } = active.question;
    const leadInKey = cards.length === 1 ? _botAskLeadInKey(active.result) : '';
    askSpeechBubble = {
      seat, variant: 'ask', text: '', cards, targetName, voiceEventId: active.result.voiceEventId,
      askerId: active.tableAsk.isBatch ? undefined : active.result.askerId,
      askPatternSeed: !active.tableAsk.isBatch && active.result.voiceEventId ? _stableHash(active.result.voiceEventId) : undefined,
      leadInKey, leadIn: leadInKey ? t(leadInKey) : '',
      questionKey: targetName ? 'named' : 'unnamed',
    };
  }
  return {
    tableAsk: active?.tableAsk,
    cardFlight: active?.flight ?? null,
    askDeniedCue: active?.denial ?? null,
    askSpeechBubble,
    reactionAsk: active && !active.question ? active.result : null,
    clearAskAnimation,
  };
}
