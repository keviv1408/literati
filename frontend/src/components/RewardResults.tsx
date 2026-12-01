'use client';
import { useEffect, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { rewardRequest } from '@/lib/api';
import { recordReceipt } from '@/lib/rewardReceipts';
import { isAndroidBuild } from '@/lib/appPaths';
import { rewardName } from '@/lib/rewardNames';
import { t } from '@/lib/i18n';
import Avatar from './Avatar';
import AccountControls from './AccountControls';
import PlayingCard from './PlayingCard';
import RewardCollection from './RewardCollection';

export default function RewardResults({ token, guest, receiptStored, rematchRoundId }: { rematchRoundId?: string; receiptStored?: boolean; token: string | null; guest: boolean }) {
  const { catalog, total, progress, setResultsVisible, equip } = useRewards();
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!token) return;
    if (!guest) {
      setResultsVisible(true);
      return () => setResultsVisible(false);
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
  }, [guest, token, setResultsVisible]);
  const milestone = catalog.find((item) => item.games === total);
  const next = catalog.find((item) => item.games > total);
  const featured = milestone ?? next ?? catalog.at(-1);
  const owned = progress?.catalog.filter(reward => progress.owned.includes(reward.id)) ?? [];
  const equipOptions = (['deck', 'avatar'] as const).flatMap(kind => {
    const latest = owned.findLast(reward => reward.kind === kind);
    const equipped = kind === 'deck' ? progress?.equipped.deckId : progress?.equipped.avatarId;
    return latest && latest.id !== equipped ? [latest] : [];
  });
  function headline() {
    if (total < 3) return t('rewards.first', { count: total });
    if (total === 4) return t('rewards.oneMore');
    if (total === 5) return 'Last Train Home + Sly';
    if (!featured) return t('rewards.collection');
    const name = rewardName(featured.id);
    if (total >= featured.games) return name;
    return t(total === featured.games - 1 ? 'rewards.oneMoreReward' : 'rewards.towardReward', {
      name, count: total, goal: featured.games,
    });
  }
  return (
    <section className="grid w-full gap-2 rounded-xl bg-emerald-950 p-4 text-paper">
      <strong>{headline()}</strong>
      {total >= 3 && featured && (featured.kind === 'avatar' ? (
        <Avatar avatarId={featured.id} displayName={rewardName(featured.id)} />
      ) : (
        <PlayingCard cardId="12_h" deckId={featured.id} size="sm" />
      ))}
      {guest && (ready || receiptStored) && !isAndroidBuild() && (
        <>
          <p>{t('rewards.signSave')}</p>
          <AccountControls
            signInOnly
            signInLabel={t(total >= 3 ? 'rewards.signEquip' : 'rewards.signButton')}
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
