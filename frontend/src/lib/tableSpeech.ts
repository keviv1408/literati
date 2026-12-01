import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { CreatureKind } from '@/components/creatures/kind';
import slyWords from '@/locales/en-sly.json';
import avatarAsks from '@/locales/en-avatar-asks.json';
import askVariants from '@/locales/en-avatar-ask-variants.json';
import recordedVariants from './en-ask-recordings.json';
import type { Language } from '@/lib/i18n';
import { parseCard, type GamePlayer } from '@/types/game';
import { getAvatarCreature, hashString } from '@/utils/avatar';

type TableVoiceLanguage = 'en' | 'ja' | 'es' | 'fr' | 'pt-BR';

export function slyAskPattern(eventId?:string) { return eventId ? hashString(eventId) % 5 + 1 : 1; }
export function slyCaption(clip:string) { return (slyWords as Record<string,string>)[clip]; }
export function slyAskClip(bubble:Extract<AskSpeechBubbleState,{variant:'ask'}>) {
  return 'sly/ask/'+slyAskPattern(bubble.voiceEventId)+'/'+bubble.cards[0];
}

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

function _englishAskVariant(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>, creature: CreatureKind) {
  const recordings: Record<string, number[]> = recordedVariants;
  const variants = recordings[voiceFolder('en', creature) + '/' + bubble.cards[0]] ?? [];
  const slot = (bubble.askPatternSeed ?? 0) % (variants.length + 1);
  return slot === 0 ? 0 : variants[slot - 1];
}

export function englishAskParts(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>, creature: CreatureKind) {
  const { cards, targetName, leadIn } = bubble;
  if (creature === 'sly' || cards.length !== 1) return;
  const variant = _englishAskVariant(bubble, creature);
  const quickAsk = creature === 'raccoon' ? undefined : avatarAsks[creature];
  const template = variant ? askVariants[creature][variant - 1] : quickAsk;
  if (!template) return;
  const { rank } = parseCard(cards[0]);
  const [opening, ending] = template
    .replace('{article}', rank === 1 || rank === 8 ? 'an' : 'a').split(/\{card\}/i);
  const address = targetName ? targetName + ', ' + opening.replace(/^(?!I\b)[A-Z]/, first => first.toLowerCase()) : opening;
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
    if (creature === 'sly') return language === 'en' ? slyAskClip(bubble) : undefined;
    const variant = language === 'en' && asker ? _englishAskVariant(bubble, creature) : 0;
    const folder = variant ? 'ask-' + variant : 'ask';
    return voiceFolder(language, creature) + '/' + folder + '/' + bubble.cards[0];
  }
  if (bubble.variant === 'declared' || bubble.replyCard) return undefined;
  return (language === 'en' && bubble.replyAudioUrl) || bubble.replyClip;
}
