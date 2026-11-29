import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { Language } from '@/lib/i18n';

export type TableClip = string | { name: string } | { asker: string; target: string };

export function askQuestionKey(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>) {
  return 'asks.question.' + (bubble.questionKey ?? 'unnamed') + (bubble.leadIn ? 'WithLeadIn' : '');
}

export function tableSpeechParts(bubble: AskSpeechBubbleState, language: Language): TableClip[] {
  if (language !== 'en') return [];
  if (bubble.variant === 'ask') {
    if (bubble.cards.length !== 1) return [];
    const parts: TableClip[] = [];
    if (bubble.askerName && bubble.targetName) parts.push({ asker: bubble.askerName, target: bubble.targetName });
    else if (bubble.askerName) parts.push({ name: bubble.askerName }, 'role/asks');
    else if (bubble.targetName) parts.push({ name: bubble.targetName });
    if (bubble.leadInKey) parts.push('lead-in/' + bubble.leadInKey.split('.').pop());
    parts.push('ask/' + bubble.cards[0]);
    return parts;
  }
  if (bubble.variant !== 'denied' || bubble.replyCard) return [];
  if (bubble.replyName) return ['deny/other-player-before-name', { name: bubble.replyName }, 'deny/other-player-after-name'];
  return bubble.replyKey ? ['deny/' + bubble.replyKey.split('.').pop()] : [];
}
