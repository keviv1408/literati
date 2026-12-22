import back from '@/assets/hotel-back.webp';
import sheet from '@/assets/hotel-deck.webp';
import train from '@/assets/last-train-home/last-train-home-48.webp';
import trainPaper from '@/assets/last-train-home/corner-paper.webp';
import hearts from '@/assets/last-train-home/7_of_hearts.webp';
import diamonds from '@/assets/last-train-home/7_of_diamonds.webp';
import clubs from '@/assets/last-train-home/7_of_clubs.webp';
import spades from '@/assets/last-train-home/7_of_spades.webp';
import monsoon from '@/assets/monsoon-matchbox/monsoon-matchbox-48.webp';
import monsoonSevens from '@/assets/monsoon-matchbox/monsoon-matchbox-sevens.webp';
import museum from '@/assets/museum-of-small-disasters/museum-of-small-disasters-48.webp';
import museumSevens from '@/assets/museum-of-small-disasters/museum-of-small-disasters-sevens.webp';
import garden from '@/assets/one-square-of-garden/one-square-of-garden-48.webp';
import gardenSevens from '@/assets/one-square-of-garden/one-square-of-garden-sevens.webp';
import saturday from '@/assets/saturday-morning/saturday-morning-48.webp';
import saturdaySevens from '@/assets/saturday-morning/saturday-morning-sevens.webp';
import type { CardRank, CardSuit } from '@/types/game';

export const backUrl = back.src;
export const deckUrl = sheet.src;
export const DEFAULT_DECK = 'classic';
const suitRows: Record<CardSuit, number> = { h: 0, d: 1, c: 2, s: 3 };
const suitFiles: Record<CardSuit, string> = { h: 'hearts', d: 'diamonds', c: 'clubs', s: 'spades' };
const rankFiles: Partial<Record<CardRank, string>> = { 1: 'ace', 11: 'jack', 12: 'queen', 13: 'king' };

const illustratedDecks = new Map([
  ['monsoon-matchbox', { sheet: monsoon.src, sevens: monsoonSevens.src }],
  ['museum-of-small-disasters', { sheet: museum.src, sevens: museumSevens.src }],
  ['one-square-of-garden', { sheet: garden.src, sevens: gardenSevens.src }],
  ['saturday-morning', { sheet: saturday.src, sevens: saturdaySevens.src }],
]);

export function deckSheet(id?: string) {
  if (id === 'impossible-hotel') return deckUrl;
  if (id === 'last-train-home') return train.src;
  return illustratedDecks.get(id ?? '')?.sheet;
}

export function trainCornerPaper(rank: CardRank, suit: CardSuit) {
  return {
    backgroundImage: `url("${trainPaper.src}")`,
    backgroundSize: '1300% 400%',
    backgroundPosition: `${(rank - 1) * 100 / 12}% ${suitRows[suit] * 100 / 3}%`,
    backgroundRepeat: 'no-repeat',
  };
}

export function cardBackground(rank: CardRank, suit: CardSuit, id?: string) {
  const atlas = deckSheet(id);
  if (!atlas) {
    const file = (rankFiles[rank] ?? rank) + '_of_' + suitFiles[suit];
    if (rank < 11) return { backgroundImage: `url("/cards/svg/${file}.svg")`, backgroundSize: '100% 100%' };
    // Contain letterboxes the court faces the way an SVG letterboxes itself.
    return {
      backgroundImage: `url("/cards/webp/${file}.webp")`,
      backgroundSize: 'contain',
      backgroundPosition: 'center',
      backgroundRepeat: 'no-repeat',
    };
  }
  if (rank === 7) {
    const sevens = illustratedDecks.get(id ?? '')?.sevens;
    if (sevens) {
      return {
        backgroundImage: `url("${sevens}")`,
        backgroundSize: '400% 100%',
        backgroundPosition: `${suitRows[suit] * 100 / 3}% 0%`,
      };
    }
    if (id !== 'last-train-home') return undefined;
    const face = { h: hearts, d: diamonds, c: clubs, s: spades }[suit];
    return { backgroundImage: `url("${face.src}")`, backgroundSize: '100% 100%' };
  }
  const index = suitRows[suit] * 12 + rank - (rank > 7 ? 2 : 1);
  return {
    backgroundImage: `url("${atlas}")`,
    backgroundSize: '800% 600%',
    backgroundPosition: `${(index % 8) * 100 / 7}% ${Math.floor(index / 8) * 20}%`,
    backgroundRepeat: 'no-repeat',
  };
}

const decoded = new Map<string, HTMLImageElement>();
const loading = new Map<string, Promise<void>>();
export function isDeckReady(id?: string) {
  const url = deckSheet(id);
  return !url || decoded.has(url);
}
export function warmCardDeck(id?: string) {
  const url = deckSheet(id);
  if (!url) return Promise.resolve();
  const existing = loading.get(url);
  if (existing) return existing;
  const image = new Image();
  image.src = url;
  if (!image.decode) return Promise.resolve();
  const promise = image.decode().then(() => { decoded.set(url, image); }).catch(() => { loading.delete(url); });
  loading.set(url, promise);
  return promise;
}
