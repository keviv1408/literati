import type { CreatureKind } from '@/components/creatures/kind';

export function storyPortrait(kind: CreatureKind) {
  return `/creatures/story/${kind}-v1.webp`;
}

export function storyGrabSheet(kind: CreatureKind) {
  return `/creatures/story/${kind}-grab-v2.webp`;
}

export function storyDenialSheet(kind: CreatureKind) {
  return `/creatures/story/${kind}-deny-v1.webp`;
}

export type StoryIntroduction = 'preview' | 'unlock';

export function storyIntroductionSheet(kind: CreatureKind, take: StoryIntroduction) {
  return `/creatures/story/${kind}-${take === 'unlock' ? 'intro' : 'hello'}-v1.webp`;
}
