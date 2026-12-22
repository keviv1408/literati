import sheet from '@/assets/hotel-guide.webp';
import { backUrl } from '@/lib/cardDeck';
import type { CardRank, CardSuit } from '@/types/game';
import CardFace from '../CardFace';
import styles from './Guide.module.css';

const sheetCards = ['1_d', '2_d', '3_d', '4_d', '5_d', '6_d', '12_h', '13_s'];

function _guideArt(rank: CardRank, suit: CardSuit) {
  const index = sheetCards.indexOf(`${rank}_${suit}`);
  if (index < 0) return undefined;
  return {
    backgroundImage: `url("${sheet.src}")`,
    backgroundSize: '400% 200%',
    backgroundPosition: `${(index % 4) * 100 / 3}% ${Math.floor(index / 4) * 100}%`,
  };
}

export default function GuideCard({ rank, suit = 'd' }: { rank: CardRank; suit?: CardSuit }) {
  return (
    <span className={styles.card} aria-hidden="true">
      <CardFace className={styles.front} rank={rank} suit={suit} deckId="impossible-hotel" art={_guideArt(rank, suit)} />
      <span className={styles.back} style={{ backgroundImage: `url("${backUrl}")` }} />
    </span>
  );
}
