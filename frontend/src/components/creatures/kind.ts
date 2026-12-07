import { t } from '@/lib/i18n';

export const CREATURE_NAMES = {
  'sir-stretchalot': 'Sir Stretchalot',
  sly: 'Sly',
  mango: 'Mango',
  'agent-hue': 'Agent Hue',
  get raccoon() { return t('creatures.raccoon'); },
  get penguin() { return t('creatures.penguin'); },
  get frog() { return t('creatures.frog'); },
  get octopus() { return t('creatures.octopus'); },
  get toucan() { return t('creatures.toucan'); },
  get elephant() { return t('creatures.elephant'); },
  get kangaroo() { return t('creatures.kangaroo'); },
  get crab() { return t('creatures.crab'); },
  get spider() { return t('creatures.spider'); },
  get gecko() { return t('creatures.gecko'); },
  get beetle() { return t('creatures.beetle'); },
  get butterfly() { return t('creatures.butterfly'); },
} as const;

export type CreatureKind = keyof typeof CREATURE_NAMES;

export function isCreatureKind(value?: string): value is CreatureKind {
  return value !== undefined && Object.hasOwn(CREATURE_NAMES, value);
}
