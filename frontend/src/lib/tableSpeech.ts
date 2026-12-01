import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { CreatureKind } from '@/components/creatures/kind';
import avatarAsks from '@/locales/en-avatar-asks.json';
import askVariants from '@/locales/en-avatar-ask-variants.json';
import { parseCard } from '@/types/game';
import { englishAskVariant, hasLegendaryVoice } from './tableVoice';

// Open tabs from the previous release can still import voice helpers from this module.
export { hasTableVoice, slyAskClip, slyCaption, tableSpeechClip, tableVoiceUrl, voiceFolder } from './tableVoice';

export function askQuestionKey(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>) {
  return 'asks.question.' + (bubble.questionKey ?? 'unnamed') + (bubble.leadIn ? 'WithLeadIn' : '');
}

export function englishAskParts(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>, creature: CreatureKind) {
  const { cards, targetName, leadIn } = bubble;
  if (hasLegendaryVoice(creature) || cards.length !== 1) return;
  const variant = englishAskVariant(bubble, creature);
  const quickAsk = creature === 'raccoon' ? undefined : avatarAsks[creature];
  const template = variant ? askVariants[creature][variant - 1] : quickAsk;
  if (!template) return;
  const { rank } = parseCard(cards[0]);
  const [opening, ending] = template
    .replace('{article}', rank === 1 || rank === 8 ? 'an' : 'a').split(/\{card\}/i);
  const address = targetName ? targetName + ', ' + opening.replace(/^(?!I\b)[A-Z]/, first => first.toLowerCase()) : opening;
  return [leadIn ? leadIn + '. ' + address : address, ending];
}
