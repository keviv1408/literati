import { AVATAR_IDS, getAvatarCreature } from '@/utils/avatar';
import { CREATURE_NAMES } from '@/components/creatures/kind';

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
};

export function rewardName(id: string) {
  if (AVATAR_IDS.includes(id)) return CREATURE_NAMES[getAvatarCreature(id, '')];
  return names[id] ?? id;
}
