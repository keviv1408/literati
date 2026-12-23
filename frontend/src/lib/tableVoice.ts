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
import { hasLegendaryVoice, voiceFolder, type LegendaryVoice, type TableVoiceLanguage } from './voiceFiles';

export { hasLegendaryVoice, tableVoiceUrl, voiceFolder } from './voiceFiles';

const legendaryWords: Record<string, string> = { ...slyWords, ...mangoWords, ...hueWords, ...stretchalotWords };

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

/** The clip's ID, which is how the server knows a custom line. */
export function customLineId(audioUrl: string): string | undefined {
  return /\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.wav$/i.exec(audioUrl)?.[1];
}

export const customLinesOf = ({ customTaunts }: GamePlayer) => [...customTaunts?.given ?? [], ...customTaunts?.denied ?? []];

/** True once the player list no longer has this recording for its player. */
export function isLineGone(players: readonly GamePlayer[], playerId: string, audioUrl: string) {
  const player = players.find(p => p.playerId === playerId);
  return !!player && !customLinesOf(player).some(line => line.audioUrl === audioUrl);
}

export function hasTableVoice(language: Language): language is TableVoiceLanguage {
  return language === 'en' || language === 'ja' || language === 'es' || language === 'fr' || language === 'pt-BR';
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
