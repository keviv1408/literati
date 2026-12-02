'use client';
import { useEffect, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { rewardRequest } from '@/lib/api';
import { recordReceipt } from '@/lib/rewardReceipts';
import { isAndroidBuild } from '@/lib/appPaths';
import { rewardName } from '@/lib/rewardNames';
import { t } from '@/lib/i18n';
import RewardArt, { LockIcon } from './RewardArt';
import AccountControls from './AccountControls';
import RewardCollection from './RewardCollection';
import styles from './RewardResults.module.css';

export default function RewardResults({ token, guest, receiptStored, rematchRoundId }: { rematchRoundId?: string; receiptStored?: boolean; token: string | null; guest: boolean }) {
  const { catalog, total, progress, refresh, equip } = useRewards();
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!token) return;
    if (!guest) {
      refresh();
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function recover() {
      try {
        const rows = await rewardRequest<{ receipt: string }[]>('guest', token!);
        if (live) {
          rows.forEach((row) => recordReceipt(row.receipt));
          setReady(true);
        }
      } catch {
        if (live) timer = setTimeout(recover, 2000);
      }
    }
    void recover();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [guest, token, refresh]);
  const milestone = catalog.find((item) => item.games === total);
  const firstDeck = milestone?.games === 1 && milestone.kind === 'deck' ? rewardName(milestone.id) : null;
  const next = catalog.find((item) => item.games > total);
  const featured = milestone ?? next ?? catalog.at(-1);
  const featuredIndex = featured ? catalog.indexOf(featured) : 0;
  const trailStart = Math.max(0, Math.min(featuredIndex - 1, catalog.length - 3));
  const visibleRewards = catalog.slice(trailStart, trailStart + 3);
  const owned = progress?.catalog.filter(reward => progress.owned.includes(reward.id)) ?? [];
  const equipOptions = (['deck', 'avatar'] as const).flatMap(kind => {
    const latest = owned.findLast(reward => reward.kind === kind);
    const equipped = kind === 'deck' ? progress?.equipped.deckId : progress?.equipped.avatarId;
    return latest && latest.id !== equipped ? [latest] : [];
  });
  function _headline() {
    if (!featured) return null;
    if (!next) return t('rewards.allUnlocked');
    if (firstDeck) return t('rewards.first', { name: firstDeck });
    const name = rewardName(featured.id);
    if (milestone) return t('rewards.unlocked', { names: name });
    return t(total === featured.games - 1 ? 'rewards.oneMoreReward' : 'rewards.towardReward', {
      name, count: total, goal: featured.games,
    });
  }
  return (
    <section className="grid w-full gap-2 rounded-xl bg-emerald-950 p-4 text-paper">
      {featured && <>
        <h2 className={styles.title}>{t('rewards.trail')}</h2>
        <p className={styles.headline}>{_headline()}</p>
        <ol className={styles.trail} aria-label={t('rewards.trail')}>
          {visibleRewards.map(reward => {
            const reached = total >= reward.games;
            const state = reached ? 'earned' : reward.id === next?.id ? 'next' : 'locked';
            const status = reached && guest ? 'claimable' : state;
            return (
              <li key={reward.id} data-state={state} aria-current={reward === featured ? 'step' : undefined}>
                <div className={styles.art}><RewardArt id={reward.id} kind={reward.kind} /></div>
                <span className={styles.node} aria-hidden="true">
                  {reached ? '✓' : state === 'next' ? '♦' : <LockIcon />}
                </span>
                <small>{t('rewards.milestone', { count: reward.games })}</small>
                <strong>{rewardName(reward.id)}</strong>
                <span className="sr-only">{t(`rewards.${status}`)}</span>
              </li>
            );
          })}
        </ol>
      </>}
      {guest && (ready || receiptStored) && !isAndroidBuild() && (
        <>
          {!firstDeck && next && <p>{t('rewards.signSave')}</p>}
          <AccountControls
            signInOnly
            signInLabel={firstDeck ? t('rewards.claimDeck', { name: firstDeck })
              : t(total > 0 ? 'rewards.signEquip' : 'rewards.signButton')}
          />
          <small>{t('rewards.browser')}</small>
        </>
      )}
      {equipOptions.map(({ id, kind }) => (
          <button
            type="button"
            key={id}
            onClick={() => {
              setFailed(false);
              const changes = kind === 'avatar' ? { avatarId: id, rematchRoundId } : { deckId: id };
              void equip(changes).catch(() => setFailed(true));
            }}
          >
            {t('rewards.equipNamed', { name: rewardName(id) })}
          </button>
        ))}
      {failed && <p role="alert">{t('account.saveFailed')}</p>}
      {(progress || guest) && <RewardCollection rematchRoundId={rematchRoundId} />}
    </section>
  );
}
