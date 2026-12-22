import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { cardBackground, deckUrl } from '@/lib/cardDeck';
import type { CardRank, CardSuit } from '@/types/game';

it('selects the matching illustration across suit boundaries and the missing sevens', () => {
  const cases: [CardRank, CardSuit, number, number][] = [
    [1, 'h', 0, 0], [6, 'h', 5, 0], [8, 'h', 6, 0], [10, 'h', 0, 1],
    [1, 'd', 4, 1], [13, 'd', 7, 2], [1, 'c', 0, 3],
    [1, 's', 4, 4], [13, 's', 7, 5],
  ];
  for (const [rank, suit, column, row] of cases) {
    expect(cardBackground(rank, suit, 'impossible-hotel')).toMatchObject({
      backgroundImage: `url("${deckUrl}")`,
      backgroundPosition: `${column * 100 / 7}% ${row * 20}%`,
    });
  }
  for (const suit of ['h', 'd', 'c', 's'] as const) {
    expect(cardBackground(7, suit, 'impossible-hotel')).toBeUndefined();
  }
});

it('resolves every starter card to a distinct bundled face for guests and new accounts', () => {
  const files = new Set<string>();
  for (const suit of ['h', 'd', 'c', 's'] as const) {
    for (let rank = 1; rank <= 13; rank++) {
      const guest = cardBackground(rank as CardRank, suit);
      expect(guest).toEqual(cardBackground(rank as CardRank, suit, 'classic'));
      const file = guest?.backgroundImage.match(/^url\("(\/cards\/[^"]+)"\)$/)?.[1];
      expect(file).toBeDefined();
      expect(existsSync(path.join(__dirname, '../../public', file!))).toBe(true);
      files.add(file!);
    }
  }
  expect(files.size).toBe(52);
});

it('keeps any six starter court cards under 500 KB and in their own proportions', () => {
  const sizes = (['h', 'd', 'c', 's'] as const).flatMap(suit => ([11, 12, 13] as const).map(rank => {
    const court = cardBackground(rank, suit);
    // The faces are wider than the card, and a stretched raster would not match the letterboxed SVG next to it.
    expect(court).toMatchObject({ backgroundSize: 'contain', backgroundPosition: 'center', backgroundRepeat: 'no-repeat' });
    return statSync(path.join(__dirname, '../../public', court!.backgroundImage.slice(5, -2))).size;
  }));
  const heaviest = sizes.sort((a, b) => b - a).slice(0, 6);
  expect(heaviest.reduce((total, size) => total + size)).toBeLessThan(500_000);
});

it('renders every train seven and uses the atlas for all other faces', () => {
  for (const suit of ['h','d','c','s'] as const) {
    for (let rank = 1; rank <= 13; rank++) {
      const art = cardBackground(rank as CardRank, suit, 'last-train-home');
      expect(art?.backgroundSize).toBe(rank === 7 ? '100% 100%' : '800% 600%');
    }
  }
});

it.each(['monsoon-matchbox', 'museum-of-small-disasters', 'one-square-of-garden', 'saturday-morning'])(
  'selects the matching seven from the four-suit strip for %s', deck => {
    for (const [index, suit] of (['h', 'd', 'c', 's'] as const).entries()) {
      expect(cardBackground(7, suit, deck)).toMatchObject({
        backgroundSize: '400% 100%',
        backgroundPosition: `${index * 100 / 3}% 0%`,
      });
    }
  },
);
