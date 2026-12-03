'use client';

import { useId, useRef, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { useLanguage } from '@/hooks/useLanguage';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { trailRewardName } from '@/lib/rewardNames';
import AccountControls from '../AccountControls';
import RewardArt from '../RewardArt';
import RewardDialog from '../RewardDialog';
import RewardGift, { type Reward } from '../RewardGift';
import styles from './HomeRewards.module.css';

export default function HomeRewards() {
  useLanguage();
  const { catalog, progress, total, confirmed, acknowledge } = useRewards();
  const [trail, setTrail] = useState(false);
  const [later, setLater] = useState(false);
  const [selected, setSelected] = useState<Reward | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useId();
  const pending = catalog.filter(row => progress?.unseen.includes(row.id));
  const gift = selected ?? (later ? null : pending[0]);
  const nextGift = pending.find(row => row.id !== gift?.id);
  const open = !!gift || trail;
  const collected = catalog.filter(row => progress?.owned.includes(row.id)).length;
  const next = catalog.find(row => row.games > total);

  function _markSeen() {
    if (gift && progress?.unseen.includes(gift.id)) acknowledge(gift.id);
  }

  function _close() {
    _markSeen();
    setLater(true);
    setTrail(false);
    setSelected(null);
  }

  if (!catalog.length) return null;
  return <>
    <button className={styles.trigger} ref={trigger} type="button" aria-haspopup="dialog"
      onClick={() => { setLater(true); setTrail(true); }}>
      <span aria-hidden="true" className={styles.medal}>♦</span>{t('rewards.trail')}
    </button>
    {open && <RewardDialog title={title} onClose={_close} returnFocus={trigger} dismissOnBackdrop={!gift}>
      {gift ? <RewardGift key={gift.id} reward={gift} title={title} onOpen={() => {
        setSelected(gift);
        _markSeen();
      }} onNext={!later && nextGift ? () => setSelected(nextGift) : undefined} /> : <>
        <header className={styles.trailHeader}>
          <h2 id={title}>{t('rewards.trail')}</h2>
          <p>{t('rewards.collected', { count: collected, goal: catalog.length })}</p>
          {!progress && total >= catalog[0].games && !isAndroidBuild() &&
            <AccountControls signInOnly signInLabel={t('rewards.signEquip')} />}
        </header>
        <ol className={styles.trail}>
          {catalog.map(row => {
            const earned = !!progress?.owned.includes(row.id);
            const claimable = !progress && total >= row.games;
            const current = next?.id === row.id;
            const reached = earned || claimable;
            const name = trailRewardName(row, reached);
            return <li key={row.id} data-state={reached ? 'earned' : current ? 'next' : 'locked'}
              className={reached && row.id === 'saturday-morning' ? styles.sevens : undefined}>
              <span className={styles.node} aria-label={t(claimable ? 'rewards.claimable' : earned ? 'rewards.earned' : current ? 'rewards.next' : 'rewards.locked')}>
                {reached ? '✓' : current ? '♦' : null}
              </span>
              <div className={styles.rowArt}><RewardArt kind={row.kind} id={row.id} mode={reached ? 'thumbnail' : 'locked'} /></div>
              <div className={styles.rowText}>
                <small>{t('rewards.milestone', { count: row.games })}</small>
                <strong>{name}</strong>
                {current && <>
                  <span>{t('rewards.next')} · {t('rewards.games', { completed: total, count: row.games })}</span>
                  <progress value={total} max={row.games} aria-label={name} />
                </>}
                {claimable && <span>{t('rewards.claimable')}</span>}
              </div>
              {earned && <button className={styles.replay} type="button" onClick={() => setSelected(row)}
                aria-label={progress?.unseen.includes(row.id) ? t('rewards.openGift') + ' · ' + name : t('rewards.replay', { name })}>
                <span aria-hidden="true">{progress?.unseen.includes(row.id) ? '♦' : '↻'}</span></button>}
            </li>;
          })}
        </ol>
      </>}
      {confirmed > 0 && <p role="status" className={styles.saved}>{t('rewards.saved', { count: confirmed })}</p>}
    </RewardDialog>}
  </>;
}
