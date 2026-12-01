'use client';
import { useEffect, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { rewardRequest } from '@/lib/api';
import { recordReceipt } from '@/lib/rewardReceipts';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import AccountControls from './AccountControls';
import PlayingCard from './PlayingCard';
import RewardCollection from './RewardCollection';

export default function RewardResults({ token, guest, receiptStored, rematchRoundId }: { rematchRoundId?: string; receiptStored?: boolean; token: string | null; guest: boolean }) {
  const { total, progress, refresh, equip } = useRewards();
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
  return (
    <section className="grid w-full gap-2 rounded-xl bg-emerald-950 p-4 text-paper">
      <strong>
        {total < 3
          ? t('rewards.first', { count: total })
          : total === 4
            ? t('rewards.oneMore')
            : total < 5
              ? 'Last Train Home'
              : 'Last Train Home + Sly'}
      </strong>
      {total >= 3 && <PlayingCard cardId="12_h" deckId="last-train-home" size="sm" />}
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
      {progress?.owned
        .filter((id) => id !== progress.equipped.deckId && id !== progress.equipped.avatarId)
        .map((id) => (
          <button
            type="button"
            key={id}
            onClick={() => {
              setFailed(false);
              void equip(id === 'avatar-13' ? { avatarId: id, rematchRoundId } : { deckId: id }).catch(() => setFailed(true));
            }}
          >
            {t(id === 'avatar-13' ? 'rewards.equipSly' : 'rewards.equipDeck')}
          </button>
        ))}
      {failed && <p role="alert">{t('account.saveFailed')}</p>}
      {(progress || guest) && <RewardCollection rematchRoundId={rematchRoundId} />}
    </section>
  );
}
