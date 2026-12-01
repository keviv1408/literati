import back from '@/assets/hotel-back.webp';
import sheet from '@/assets/hotel-deck.webp';
import train from '@/assets/last-train-home/last-train-home-48.webp';
import hearts from '@/assets/last-train-home/7_of_hearts.webp';
import diamonds from '@/assets/last-train-home/7_of_diamonds.webp';
import clubs from '@/assets/last-train-home/7_of_clubs.webp';
import spades from '@/assets/last-train-home/7_of_spades.webp';
import monsoon from '@/assets/monsoon-matchbox/monsoon-matchbox-48.webp';
import monsoonSevens from '@/assets/monsoon-matchbox/monsoon-matchbox-sevens.webp';
import type { CardRank, CardSuit } from '@/types/game';

export const backUrl = back.src;
export const deckUrl = sheet.src;
const suitRows: Record<CardSuit, number> = { h: 0, d: 1, c: 2, s: 3 };

export function deckSheet(id?: string) {
  if (id === 'monsoon-matchbox') return monsoon.src;
  return id === 'last-train-home' ? train.src : deckUrl;
}

export function cardBackground(rank: CardRank, suit: CardSuit, id?: string) {
  if (rank === 7) {
    if (id === 'monsoon-matchbox') {
      return {
        backgroundImage: `url("${monsoonSevens.src}")`,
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
    backgroundImage: `url("${deckSheet(id)}")`,
    backgroundSize: '800% 600%',
    backgroundPosition: `${(index % 8) * 100 / 7}% ${Math.floor(index / 8) * 20}%`,
    backgroundRepeat: 'no-repeat',
  };
}

const decoded = new Map<string, HTMLImageElement>();
const loading = new Map<string, Promise<void>>();
export function isDeckReady(id?: string) { return decoded.has(deckSheet(id)); }
export function warmCardDeck(id?: string) {
  const url = deckSheet(id);
  const existing = loading.get(url);
  if (existing) return existing;
  const image = new Image();
  image.src = url;
  if (!image.decode) return Promise.resolve();
  const promise = image.decode().then(() => { decoded.set(url, image); }).catch(() => { loading.delete(url); });
  loading.set(url, promise);
  return promise;
}
