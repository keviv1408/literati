import { backUrl } from '@/lib/cardDeck';
import type { CardRank, CardSuit } from '@/types/game';
import CardFace from '../CardFace';
import styles from './Guide.module.css';

export default function GuideCard({ rank, suit = 'd' }: { rank: CardRank; suit?: CardSuit }) {
  return (
    <span className={styles.card} aria-hidden="true">
      <CardFace className={styles.front} rank={rank} suit={suit} deckId="impossible-hotel" />
      <span className={styles.back} style={{ backgroundImage: `url("${backUrl}")` }} />
    </span>
  );
}
