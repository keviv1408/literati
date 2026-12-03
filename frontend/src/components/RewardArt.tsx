import { getAvatarCreature, getLegendaryCreature } from '@/utils/avatar';
import { rewardName } from '@/lib/rewardNames';
import Avatar from './Avatar';
import PlayingCard from './PlayingCard';
import platform from './AvatarPlatform.module.css';
import styles from './RewardArt.module.css';

type Props = {
  id: string;
  kind: 'avatar' | 'deck';
  mode?: 'thumbnail' | 'preview' | 'unlock' | 'locked';
};

export default function RewardArt({ id, kind, mode = 'thumbnail' }: Props) {
  if (mode === 'locked') {
    const mask = kind === 'avatar' ? `url("/creatures/platform/${getAvatarCreature(id, '')}.webp")` : undefined;
    return <div className={styles.art} data-kind={kind} data-mode="locked" aria-hidden="true">
      <span className={styles.silhouette} style={{ maskImage: mask }} />
      <LockIcon />
    </div>;
  }
  const legendary = getLegendaryCreature(id);
  const sevens = id === 'saturday-morning';
  const cards = sevens ? ['7_h', '7_d', '7_c', '7_s'] : mode === 'thumbnail' ? ['12_h'] : ['1_s', '7_d', '12_h'];
  return (
    <div aria-hidden="true" className={styles.art} data-kind={kind} data-mode={mode}>
      {kind === 'deck' ? (
        <div className={sevens ? styles.sevens : styles.fan}>
          {cards.map(card => (
            <div key={card}><PlayingCard cardId={card} deckId={id} /></div>
          ))}
        </div>
      ) : legendary && mode !== 'thumbnail' ? (
        <span data-creature={legendary}
          className={platform.greeting + (mode === 'unlock' ? ' ' + platform.entrance : '')} />
      ) : (
        <Avatar avatarId={id} displayName={rewardName(id)} variant="platform" />
      )}
    </div>
  );
}

export function LockIcon() {
  return <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <rect x="3" y="7" width="10" height="7" rx="2" /><path d="M5 7V5a3 3 0 0 1 6 0v2" />
  </svg>;
}
