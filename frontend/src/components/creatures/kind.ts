import { t } from '@/lib/i18n';

export const CREATURE_NAMES = {
  raccoon: t('creatures.raccoon'),
  penguin: t('creatures.penguin'),
  frog: t('creatures.frog'),
  octopus: t('creatures.octopus'),
  toucan: t('creatures.toucan'),
  elephant: t('creatures.elephant'),
  kangaroo: t('creatures.kangaroo'),
  crab: t('creatures.crab'),
  spider: t('creatures.spider'),
  gecko: t('creatures.gecko'),
  beetle: t('creatures.beetle'),
  butterfly: t('creatures.butterfly'),
} as const;

export type CreatureKind = keyof typeof CREATURE_NAMES;

export function isCreatureKind(value?: string): value is CreatureKind {
  return value !== undefined && Object.hasOwn(CREATURE_NAMES, value);
}
