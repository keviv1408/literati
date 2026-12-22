'use client';
import { useEffect, useId, useState } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { useRewards } from '@/contexts/RewardsContext';
import { rewardRequest } from '@/lib/api';
import { ignoreRetryFailure } from '@/lib/apiErrorReport';
import { guestGiftsSeen, pendingReceipts, recordReceipt, rememberGuestGift } from '@/lib/rewardReceipts';
import { isAndroidBuild } from '@/lib/appPaths';
import { rewardName, trailRewardName } from '@/lib/rewardNames';
import { t } from '@/lib/i18n';
import RewardArt from './RewardArt';
import AccountControls from './AccountControls';
import RewardCollection from './RewardCollection';
import RewardDialog from './RewardDialog';
import RewardGift, { type Reward } from './RewardGift';
import styles from './RewardResults.module.css';

type Props = {
  token: string | null;
  guest: boolean;
  rewardReceipt?: string;
  rematchRoundId?: string;
  rewardRevision?: number;
};

export default function RewardResults({ token, guest, rewardReceipt, rematchRoundId, rewardRevision }: Props) {
  const { catalog, total, progress, refresh, equip, loadedRevision } = useRewards();
  const { keepsGuestSeat } = useAccount();
  const [failed, setFailed] = useState(false);
  const [guestResult, setGuestResult] = useState<{ total: number; receipt?: string }>();
  const [collectionReward, setCollectionReward] = useState<Reward>();
  useEffect(() => {
    if (!token) return;
    if (!guest) {
      if (rewardRevision === undefined) refresh();
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function recover() {
      try {
        const rows = await rewardRequest<{ receipt: string }[]>('guest', token!, 'GET', undefined, ignoreRetryFailure);
        if (live) {
          rows.forEach((row) => recordReceipt(row.receipt));
          setGuestResult({ total: pendingReceipts().length, receipt: rewardReceipt ?? rows.at(-1)?.receipt });
        }
      } catch {
        if (live) {
          if (rewardReceipt) setGuestResult({ total: pendingReceipts().length, receipt: rewardReceipt });
          timer = setTimeout(recover, 2000);
        }
      }
    }
    void recover();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [guest, token, refresh, rewardReceipt, rewardRevision]);
  const milestone = catalog.find((item) => item.games === total);
  const resultReady = rewardRevision !== undefined &&
    (guest ? !!guestResult?.receipt : loadedRevision >= rewardRevision);
  const earned = guest
    ? catalog.find(reward => reward.games === guestResult?.total)
    : milestone && progress?.unseen.includes(milestone.id) ? milestone : undefined;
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
    if (milestone) return t('rewards.unlocked', { names: rewardName(milestone.id) });
    return t(total === featured.games - 1 ? 'rewards.oneMoreReward' : 'rewards.towardReward', {
      count: total, goal: featured.games,
    });
  }
  // The account has the rewards now, so a guest's count of zero would look like a loss.
  if (keepsGuestSeat) return <section className="w-full rounded-xl bg-emerald-950 p-4"><AccountControls signInOnly /></section>;
  return (
    <section className="grid w-full gap-2 rounded-xl bg-emerald-950 p-4 text-paper">
      {resultReady && catalog.length > 0 &&
        <SummaryGift earned={earned} guestReceipt={guest ? guestResult?.receipt : undefined} onCollection={setCollectionReward} />}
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
                <div className={styles.art}><RewardArt id={reward.id} kind={reward.kind} mode={reached ? 'thumbnail' : 'locked'} /></div>
                <span className={styles.node} aria-hidden="true">
                  {reached ? '✓' : state === 'next' ? '♦' : null}
                </span>
                <small>{t('rewards.milestone', { count: reward.games })}</small>
                <strong>{trailRewardName(reward, reached)}</strong>
                <span className="sr-only">{t(`rewards.${status}`)}</span>
              </li>
            );
          })}
        </ol>
      </>}
      {guest && (!!guestResult || rewardReceipt) && !isAndroidBuild() && (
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
      {(progress || guest) && <RewardCollection key={collectionReward?.id} initialReward={collectionReward} rematchRoundId={rematchRoundId} />}
    </section>
  );
}

function SummaryGift({ earned, guestReceipt, onCollection }: {
  earned?: Reward;
  guestReceipt?: string;
  onCollection: (reward: Reward) => void;
}) {
  // Only the reward from this finish belongs on this summary, even if progress changes in another tab.
  const [gift, setGift] = useState(() => guestReceipt && earned && guestGiftsSeen().has(earned.id) ? undefined : earned);
  const { acknowledge } = useRewards();
  const title = useId();
  if (!gift) return null;

  const _markSeen = () => {
    if (guestReceipt) rememberGuestGift(gift.id, guestReceipt);
    else acknowledge(gift.id);
  };
  return <RewardDialog title={title} onClose={() => {
    _markSeen();
    setGift(undefined);
  }}>
    <RewardGift reward={gift} title={title} onOpen={_markSeen} onCollection={() => {
      setGift(undefined);
      onCollection(gift);
    }} />
  </RewardDialog>;
}
