const names: Record<string, string> = {
  'avatar-13': 'Sly',
  'avatar-14': 'Mango',
  'impossible-hotel': 'Impossible Hotel',
  'last-train-home': 'Last Train Home',
  'monsoon-matchbox': 'Monsoon Matchbox',
};

export function rewardName(id: string) {
  return names[id] ?? id;
}
