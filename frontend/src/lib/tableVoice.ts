import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { CreatureKind } from '@/components/creatures/kind';
import stretchalotWords from '@/locales/en-sir-stretchalot.json';
import hueWords from '@/locales/en-agent-hue.json';
import mangoWords from '@/locales/en-mango.json';
import slyWords from '@/locales/en-sly.json';
import recordedVariants from './en-ask-recordings.json';
import type { Language } from '@/lib/i18n';
import type { GamePlayer } from '@/types/game';
import { getAvatarCreature, hashString } from '@/utils/avatar';

type TableVoiceLanguage = 'en' | 'ja' | 'es' | 'fr' | 'pt-BR';

const legendaryWords: Record<string, string> = { ...slyWords, ...mangoWords, ...hueWords, ...stretchalotWords };

export type LegendaryVoice = 'sly' | 'mango' | 'agent-hue' | 'sir-stretchalot';

export function hasLegendaryVoice(creature: CreatureKind): creature is LegendaryVoice {
  return creature === 'sly' || creature === 'mango' || creature === 'agent-hue' || creature === 'sir-stretchalot';
}

export function legendaryCaption(clip: string) {
  return legendaryWords[clip];
}

export const slyCaption = legendaryCaption;

export function legendaryAskClip(creature: LegendaryVoice, bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>) {
  const pattern = bubble.voiceEventId ? hashString(bubble.voiceEventId) % 5 + 1 : 1;
  return `${creature}/ask/${pattern}/${bubble.cards[0]}`;
}

export function slyAskClip(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>) {
  return legendaryAskClip('sly', bubble);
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

export function englishAskVariant(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>, creature: CreatureKind) {
  const recordings: Record<string, number[]> = recordedVariants;
  const variants = recordings[voiceFolder('en', creature) + '/' + bubble.cards[0]] ?? [];
  const slot = (bubble.askPatternSeed ?? 0) % (variants.length + 1);
  return slot === 0 ? 0 : variants[slot - 1];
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
    if (hasLegendaryVoice(creature)) return language === 'en' ? legendaryAskClip(creature, bubble) : undefined;
    const variant = language === 'en' && asker ? englishAskVariant(bubble, creature) : 0;
    const folder = variant ? 'ask-' + variant : 'ask';
    return voiceFolder(language, creature) + '/' + folder + '/' + bubble.cards[0];
  }
  if (bubble.variant === 'declared' || bubble.replyCard) return undefined;
  return (language === 'en' && bubble.replyAudioUrl) || bubble.replyClip;
}
