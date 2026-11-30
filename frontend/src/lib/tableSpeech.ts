import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { CreatureKind } from '@/components/creatures/kind';
import avatarAsks from '@/locales/en-avatar-asks.json';
import type { Language } from '@/lib/i18n';
import { parseCard, type GamePlayer } from '@/types/game';
import { getAvatarCreature } from '@/utils/avatar';

type TableVoiceLanguage = 'en' | 'ja' | 'es' | 'fr' | 'pt-BR';

export function hasTableVoice(language: Language): language is TableVoiceLanguage {
  return language === 'en' || language === 'ja' || language === 'es' || language === 'fr' || language === 'pt-BR';
}

export function tableVoiceUrl(language: TableVoiceLanguage, clip: string) {
  return `/sounds/table/${language}/${clip}.mp3`;
}

export function voiceFolder(language: TableVoiceLanguage, creature: CreatureKind) {
  return language === 'en' && creature === 'raccoon' ? 'amuro' : creature;
}

export function askQuestionKey(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>) {
  return 'asks.question.' + (bubble.questionKey ?? 'unnamed') + (bubble.leadIn ? 'WithLeadIn' : '');
}

export function englishAskParts(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>, creature: CreatureKind) {
  const { cards, targetName, leadIn } = bubble;
  if (creature === 'raccoon' || cards.length !== 1) return;
  const { rank } = parseCard(cards[0]);
  const [opening, ending] = avatarAsks[creature]
    .replace('{article}', rank === 1 || rank === 8 ? 'an' : 'a').split('{card}');
  const address = targetName ? targetName + ', ' + opening[0].toLowerCase() + opening.slice(1) : opening;
  return [leadIn ? leadIn + '. ' + address : address, ending];
}

export function tableSpeechClip(
  bubble: AskSpeechBubbleState,
  language: Language,
  asker?: Pick<GamePlayer, 'avatarId' | 'displayName'>,
): string | undefined {
  if (!hasTableVoice(language)) return undefined;
  if (bubble.variant === 'ask') {
    if (bubble.cards.length !== 1) return undefined;
    const creature = asker ? getAvatarCreature(asker.avatarId, asker.displayName) : 'raccoon';
    return voiceFolder(language, creature) + '/ask/' + bubble.cards[0];
  }
  if (bubble.variant === 'declared' || bubble.replyCard) return undefined;
  return (language === 'en' && bubble.replyAudioUrl) || bubble.replyClip;
}
