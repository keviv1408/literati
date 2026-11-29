import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { Language } from '@/lib/i18n';
import type { GamePlayer } from '@/types/game';
import { getAvatarCreature } from '@/utils/avatar';

export function askQuestionKey(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>) {
  return 'asks.question.' + (bubble.questionKey ?? 'unnamed') + (bubble.leadIn ? 'WithLeadIn' : '');
}

export function tableSpeechClip(
  bubble: AskSpeechBubbleState,
  language: Language,
  asker?: Pick<GamePlayer, 'avatarId' | 'displayName'>,
): string | undefined {
  if (language !== 'en') return undefined;
  if (bubble.variant === 'ask') {
    if (bubble.cards.length !== 1) return undefined;
    const creature = asker ? getAvatarCreature(asker.avatarId, asker.displayName) : 'raccoon';
    return (creature === 'raccoon' ? 'amuro' : creature) + '/ask/' + bubble.cards[0];
  }
  if (bubble.variant === 'declared' || bubble.replyCard) return undefined;
  return bubble.replyAudioUrl || bubble.replyClip;
}
