import type { CSSProperties } from 'react';
import { cardBackground, deckSheet, trainCornerPaper } from '@/lib/cardDeck';
import { cardRankLabel, SUIT_SYMBOLS, type CardRank, type CardSuit } from '@/types/game';

const pips: Record<CardSuit, string> = {
  h: 'M50 94C43 83 4 60 4 32C4 6 37 0 50 23C63 0 96 6 96 32C96 60 57 83 50 94Z',
  d: 'M50 2 94 50 50 98 6 50Z',
  c: 'M50 4C68 4 78 25 63 40C86 25 102 42 97 61C92 78 72 84 57 68Q59 84 72 96H28Q41 83 43 68C29 84 9 78 4 62C-1 42 14 26 38 40C23 25 32 4 50 4Z',
  s: 'M50 2C58 18 94 37 96 54C100 78 75 88 57 69Q59 84 72 96H28Q41 84 43 69C25 88 0 78 4 54C6 37 42 18 50 2Z',
};

// The alternate rules can deal sevens, which have no hotel illustration.
const sevenPips = [[67,70], [133,70], [100,110], [67,150], [133,150], [67,230], [133,230]];

export default function CardFace({ rank, suit, deckId, art, className = 'absolute inset-0 pointer-events-none' }: {
  rank: CardRank;
  suit: CardSuit;
  deckId?: string;
  art?: CSSProperties;
  className?: string;
}) {
  const face = art ?? cardBackground(rank, suit, deckId);
  const classic = !deckSheet(deckId);
  return (
    <span className={className} style={classic ? undefined : face}>
      <CardMarkings rank={rank} suit={suit} deckId={deckId} showSevenPips={!face || classic} />
      {classic && <span className="absolute inset-0" style={face} />}
    </span>
  );
}

// The train illustrations reserve different amounts of paper for each corner.
function _trainCornerSize(rank: CardRank, suit: CardSuit, bottom: boolean): [number, number] {
  if (rank === 7) {
    const height = { h: 70, d: 80, c: 75, s: 60 }[suit];
    return [suit === 'c' ? 58 : 53, height];
  }
  if (suit === 'd' && rank < 7) return bottom ? [rank === 4 ? 32 : 42, 39] : [54, 59];
  if (suit === 'h' && rank > 7) return [43, 63];
  if (suit === 's' && rank === 10 && bottom) return [52, 52];
  return [bottom ? 52 : 56, 63];
}

function CardMarkings({ rank, suit, deckId, showSevenPips }: {
  rank: CardRank; suit: CardSuit; deckId?: string; showSevenPips: boolean;
}) {
  const train = deckId === 'last-train-home';
  const inkOverArt = deckId === 'saturday-morning';
  const label = cardRankLabel(rank);
  const ink = suit === 'h' || suit === 'd' ? '#b51d17' : '#20211d';
  const corner = (
    <g stroke={inkOverArt ? '#ffedce' : undefined} strokeLinejoin="round" paintOrder="stroke fill">
      {!train && !inkOverArt && <rect x="2" y="2" width="42" height="77" rx="4" fill="#fce9c4" />}
      <text x="23" y="36" textAnchor="middle" fontFamily="Times New Roman, serif" fontSize="43" fontWeight="bold"
        strokeWidth="4" textLength={rank === 10 ? 38 : undefined} lengthAdjust="spacingAndGlyphs">{label}</text>
      <path d={pips[suit]} transform="translate(5 43) scale(.36)" strokeWidth="11" />
    </g>
  );
  function _corner(bottom: boolean) {
    if (!train) return corner;
    const [width, height] = _trainCornerSize(rank, suit, bottom);
    return <svg width={width} height={height} viewBox="0 0 46 80">{corner}</svg>;
  }
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300" preserveAspectRatio="none"
      width="100%" height="100%" fill={ink} data-rank={label} aria-hidden="true"
      style={train ? trainCornerPaper(rank, suit) : undefined}>
      <title>{`${label} ${SUIT_SYMBOLS[suit]}`}</title>
      {_corner(false)}
      <g transform="translate(200 300) rotate(180)">{_corner(true)}</g>
      {showSevenPips && rank === 7 && sevenPips.map(([x, y]) => (
        <g key={x + '-' + y} transform={`translate(${x} ${y}) rotate(${y > 150 ? 180 : 0})`}>
          <path d={pips[suit]} transform="scale(.37) translate(-50 -50)" />
        </g>
      ))}
    </svg>
  );
}
