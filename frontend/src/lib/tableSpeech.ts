import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { Language } from '@/lib/i18n';
import type { GamePlayer } from '@/types/game';
import { getAvatarCreature } from '@/utils/avatar';

export type TableClip = string | { asker: string; target: string };

export function tableVoiceRosterKey(players: readonly GamePlayer[]) {
  return JSON.stringify(players.map(player => [player.teamId, player.displayName]));
}

export function askQuestionKey(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>) {
  return 'asks.question.' + (bubble.questionKey ?? 'unnamed') + (bubble.leadIn ? 'WithLeadIn' : '');
}

export function tableSpeechParts(
  bubble: AskSpeechBubbleState,
  language: Language,
  asker?: Pick<GamePlayer, 'avatarId' | 'displayName'>,
): TableClip[] {
  if (language !== 'en') return [];
  if (bubble.variant === 'ask') {
    if (bubble.cards.length !== 1) return [];
    const parts: TableClip[] = [];
    if (bubble.askerName && bubble.targetName) parts.push({ asker: bubble.askerName, target: bubble.targetName });
    const creature = asker ? getAvatarCreature(asker.avatarId, asker.displayName) : 'raccoon';
    parts.push((creature === 'raccoon' ? 'amuro' : creature) + '/ask/' + bubble.cards[0]);
    return parts;
  }
  if (bubble.variant === 'declared' || bubble.replyCard || !bubble.replyClip) return [];
  return [bubble.replyClip];
}
