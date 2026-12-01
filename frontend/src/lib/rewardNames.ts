const names: Record<string, string> = {
  'avatar-13': 'Sly',
  'impossible-hotel': 'Impossible Hotel',
  'last-train-home': 'Last Train Home',
  'monsoon-matchbox': 'Monsoon Matchbox',
};

export function rewardName(id: string) {
  return names[id] ?? id;
}
