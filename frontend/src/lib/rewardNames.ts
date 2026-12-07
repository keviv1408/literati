import { AVATAR_IDS, getAvatarCreature } from '@/utils/avatar';
import { CREATURE_NAMES } from '@/components/creatures/kind';
import { DEFAULT_DECK } from './cardDeck';
import { t } from './i18n';

const names: Record<string, string> = {
  'avatar-13': 'Sly',
  'avatar-14': 'Mango',
  'avatar-15': 'Agent Hue',
  'avatar-16': 'Sir Stretchalot',
  'museum-of-small-disasters': 'Museum of Small Disasters',
  'one-square-of-garden': 'One Square of Garden',
  'impossible-hotel': 'Impossible Hotel',
  'last-train-home': 'Last Train Home',
  'monsoon-matchbox': 'Monsoon Matchbox',
  'saturday-morning': 'Saturday Morning',
};

export function rewardName(id: string) {
  if (id === DEFAULT_DECK) return t('rewards.classicDeck');
  if (AVATAR_IDS.includes(id)) return CREATURE_NAMES[getAvatarCreature(id, '')];
  return names[id] ?? id;
}

export function trailRewardName(reward: { id: string; kind: 'avatar' | 'deck' }, reached: boolean) {
  return reached ? rewardName(reward.id) : t(reward.kind === 'deck' ? 'rewards.mysteryDeck' : 'rewards.mysteryAvatar');
}
