import { backUrl, cardBackground } from '@/lib/cardDeck';
import { cardRankLabel, type CardRank, type CardSuit } from '@/types/game';
import CardMarkings from '../CardMarkings';
import styles from './Guide.module.css';

export default function GuideCard({ rank, suit = 'd' }: { rank: CardRank; suit?: CardSuit }) {
  return (
    <span className={styles.card} aria-hidden="true">
      <span className={styles.front} style={cardBackground(rank, suit)}>
        <CardMarkings rank={cardRankLabel(rank)} suit={suit} />
      </span>
      <span className={styles.back} style={{ backgroundImage: `url("${backUrl}")` }} />
    </span>
  );
}
