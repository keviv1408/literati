import type { CreatureKind } from '@/components/creatures/kind';

// Kept apart from tableVoice so the home page does not download every spoken line.
export type TableVoiceLanguage = 'en' | 'ja' | 'es' | 'fr' | 'pt-BR';
export type LegendaryVoice = 'sly' | 'mango' | 'agent-hue' | 'sir-stretchalot';

export function hasLegendaryVoice(creature: CreatureKind): creature is LegendaryVoice {
  return creature === 'sly' || creature === 'mango' || creature === 'agent-hue' || creature === 'sir-stretchalot';
}

export function tableVoiceUrl(language: TableVoiceLanguage, clip: string) {
  return `/sounds/table/${language}/${clip}.mp3`;
}

export function voiceFolder(language: TableVoiceLanguage, creature: CreatureKind) {
  return language === 'en' && creature === 'raccoon' ? 'amuro' : creature;
}
