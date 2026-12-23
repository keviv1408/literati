'use client';
import { useLanguage } from '@/hooks/useLanguage';
import { t, type Language } from '@/lib/i18n';

import { useEffect, useEffectEvent, useState } from 'react';
import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { useSafety } from '@/contexts/SafetyContext';
import { getPlayerSeatElement } from '@/hooks/useAskResultAnimations';
import { cardLabel, DEFAULT_BOT_DELAY_MS, type AskResultPayload, type DeclarationResultPayload, type GamePlayer } from '@/types/game';
import { hasLegendaryVoice, hasTableVoice, isLineGone, legendaryCaption } from '@/lib/tableVoice';
import portugueseVoices from '@/locales/pt-BR-avatar-voices.json';
import frenchVoices from '@/locales/fr-avatar-voices.json';
import spanishReplies from '@/locales/es-avatar-replies.json';
import japaneseReplies from '@/locales/ja-avatar-replies.json';
import avatarReplies from '@/locales/en-avatar-replies.json';
import { AVATAR_IDS, getAvatarCreature, getLegendaryCreature, hashString } from '@/utils/avatar';

const DECLARATION_BUBBLE_MS = 1200;
const GIVEN_LINES = [
  'asks.reactions.given_lines0',
  'asks.reactions.given_lines1',
  'asks.reactions.given_lines2',
  'asks.reactions.given_lines3',
  'asks.reactions.given_lines4',
  'asks.reactions.given_lines5',
  'asks.reactions.given_lines6',
  'asks.reactions.given_lines7',
  'asks.reactions.given_lines8',
];
const DENIED_LINES = [
  'asks.reactions.denied_lines0',
  'asks.reactions.denied_lines1',
  'asks.reactions.denied_lines2',
  'asks.reactions.denied_lines3',
  'asks.reactions.denied_lines4',
  'asks.reactions.denied_lines5',
  'asks.reactions.denied_lines6',
  'asks.reactions.denied_lines7',
  'asks.reactions.denied_lines8',
];
const DECLARED_LINES = ['asks.reactions.declared_lines0', 'asks.reactions.declared_lines1', 'asks.reactions.declared_lines2', 'asks.reactions.declared_lines3'];

// Keyed on the event so every client shows the same line.
function _pickLine(lines: readonly string[], key: string): string {
  return lines[hashString(key) % lines.length];
}

function _askReply(move: AskResultPayload, target: GamePlayer | undefined, players: readonly GamePlayer[], language: Language) {
  const lines = move.success ? GIVEN_LINES : DENIED_LINES;
  const seed = hashString(`${move.askerId}|${move.targetId}|${move.cardId}`);
  if (hasTableVoice(language) && (language !== 'fr' || (move.batchCardIds?.length ?? 0) < 2)) {
    const kind = move.success ? 'given' : 'denied';
    const custom = language === 'en' && !target?.isBot && !target?.isGuest ? target?.customTaunts?.[kind]?.filter(taunt =>
      taunt.avatarId === target.avatarId && (AVATAR_IDS.includes(taunt.avatarId) || getLegendaryCreature(taunt.avatarId)) && taunt.text && taunt.audioUrl,
    ) ?? [] : [];
    const creature = target ? getAvatarCreature(target.avatarId, target.displayName) : 'raccoon';
    const folder = move.success ? 'given' : 'deny';
    const legendary = hasLegendaryVoice(creature);
    const replies = legendary ? undefined : language === 'en'
      ? (creature !== 'raccoon' ? avatarReplies[creature][kind] : undefined)
      : { ja: japaneseReplies, es: spanishReplies, fr: frenchVoices.cast, 'pt-BR': portugueseVoices }[language][creature][kind];
    const stockCount = legendary ? 10 : (replies?.length ?? lines.length);
    const replySeed = (legendary || custom.length > 0) && move.voiceEventId ? hashString(move.voiceEventId) : seed;
    const index = replySeed % (stockCount + custom.length);
    if (index >= stockCount) {
      const taunt = custom[index - stockCount];
      return { line: taunt.text, replyAudioUrl: taunt.audioUrl };
    }
    if (legendary) {
      if (language !== 'en' || (move.batchCardIds?.length ?? 0) >= 2) return { line: t(lines[index % lines.length]) };
      const replyClip = `${creature}/${folder}/${kind}_lines${index}`;
      return { line: legendaryCaption(replyClip), replyClip };
    }
    if (replies) {
      return { line: replies[index], replyClip: `${creature}/${folder}/${kind}_lines${index}` };
    }
    const key = lines[index];
    return { line: t(key), replyClip: 'amuro/' + folder + '/' + key.split('.').pop() };
  }
  const key = lines[seed % (lines.length + 1)];
  if (key) return { line: t(key) };

  const asker = players.find(player => player.playerId === move.askerId);
  const alternatives = players.filter(player =>
    asker && player.teamId !== asker.teamId && player.playerId !== move.targetId &&
    player.cardCount > 0 && !player.isEliminated,
  ).sort((a, b) => a.seatIndex - b.seatIndex);
  if (!alternatives.length) {
    const fallback = lines[seed % lines.length];
    return { line: t(fallback) };
  }
  const other = alternatives[seed % alternatives.length];
  return { line: t('asks.reactions.otherPlayer', { name: other.displayName }) };
}

export function getReplyReadMs(botDelayMs = DEFAULT_BOT_DELAY_MS) {
  return Math.round(botDelayMs * 0.4);
}

export function useReactionBubble(
  reactionAsk: AskResultPayload | null,
  lastDeclareResult: DeclarationResultPayload | null,
  players: readonly GamePlayer[],
  botDelayMs = DEFAULT_BOT_DELAY_MS,
): AskSpeechBubbleState | null {
  const move = reactionAsk ?? lastDeclareResult;
  const language = useLanguage();
  const readReplyDuration = useEffectEvent(() => getReplyReadMs(botDelayMs));
  const { blocked } = useSafety();
  // The speaker as they were when the reply began: other lines or another name would pick a second reply for the same move.
  const [shown, setShown] = useState<{ move: typeof move; seat: HTMLElement; wasBlocked: boolean; speaker?: GamePlayer } | null>(null);
  const readSpeaker = useEffectEvent((playerId: string) => ({
    wasBlocked: blocked.has(playerId), speaker: players.find(player => player.playerId === playerId),
  }));

  useEffect(() => {
    if (!move) return;
    const isAsk = move.type === 'ask_result';
    if (!isAsk && (!move.correct || move.timedOut)) return;
    const playerId = isAsk ? move.targetId : move.declarerId;
    const duration = isAsk ? readReplyDuration() : DECLARATION_BUBBLE_MS;
    const showTimer = setTimeout(() => {
      const seat = getPlayerSeatElement(playerId);
      if (seat) setShown({ move, seat, ...readSpeaker(playerId) });
    }, 0);
    const hideTimer = setTimeout(() => setShown(null), duration);
    return () => {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
    };
  }, [move]);

  if (!move || shown?.move !== move) return null;
  const seat = shown.seat;
  if (move.type !== 'ask_result') {
    return { seat, variant: 'declared', text: t(_pickLine(DECLARED_LINES, `${move.declarerId}|${move.halfSuitId}`)) };
  }
  const { line, replyClip, replyAudioUrl } = _askReply(move, shown.speaker, players, language);
  const blockedNow = blocked.has(move.targetId);
  if (shown.wasBlocked !== blockedNow || (replyAudioUrl && (blockedNow || isLineGone(players, move.targetId, replyAudioUrl)))) {
    // Nothing takes the place of a reply that ends early, for the rest of this move.
    setShown(null);
    return null;
  }
  const replyCard = (move.batchCardIds?.length ?? 0) >= 2 ? move.cardId : undefined;
  const text = !replyCard ? line :
    t(move.success ? 'asks.reactions.batchYes' : 'asks.reactions.batchNo', { card: cardLabel(move.cardId), line });
  const clearGrab = move.success && !replyCard && players.some(player =>
    player.playerId === move.askerId && player.avatarId === 'avatar-16');
  return {
    seat, clearGrab, variant: move.success ? 'given' : 'denied', text, replyCard, replyClip, replyAudioUrl,
    ...(replyAudioUrl && { replySpeakerId: move.targetId, replyLine: line }),
  };
}
