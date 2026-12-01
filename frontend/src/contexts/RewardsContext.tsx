'use client';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import styles from '@/components/AvatarPlatform.module.css';
import { useAccount, useAccountProfile } from './AccountContext';
import { rewardRequest, type RewardProgress } from '@/lib/api';
import { pendingReceipts, receiptKeyPrefix, settleReceipts } from '@/lib/rewardReceipts';
import { rewardName } from '@/lib/rewardNames';
import { i18n, t } from '@/lib/i18n';
import { isMuted } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';

export function playSlyVoice(clip: 'preview' | 'unlock') {
  if (i18n.resolvedLanguage !== 'en' || isMuted() || !soundManager.volume) return;
  const audio = new Audio('/sounds/table/en/sly/' + clip + '.mp3');
  audio.volume = soundManager.volume;
  void audio.play()?.catch(() => {});
}
const Rewards = createContext<{
  catalog: RewardProgress['catalog'];
  progress: RewardProgress | null;
  total: number;
  refresh: () => void;
  equip: (changes: { avatarId?: string; deckId?: string; rematchRoundId?: string }) => Promise<void>;
}>({
  catalog: [],
  progress: null,
  total: 0,
  refresh: () => {},
  equip: async () => {},
});
export const useRewards = () => useContext(Rewards);
export function RewardsProvider({ children }: { children: ReactNode }) {
  const { session } = useAccount();
  return (
    <RewardsState key={session?.user.id ?? 'guest'} token={session?.access_token}>
      {children}
    </RewardsState>
  );
}
function RewardsState({ children, token }: { children: ReactNode; token?: string }) {
  const profile = useAccountProfile();
  const [progress, setProgress] = useState<RewardProgress | null>(null);
  const [catalog, setCatalog] = useState<RewardProgress['catalog']>([]);
  useEffect(() => {
    if (token) return;
    let live = true;
    rewardRequest<RewardProgress['catalog']>('catalog', '')
      .then((rows) => {
        if (live) setCatalog(rows);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [token]);
  const [count, setCount] = useState(0);
  const [entrance, setEntrance] = useState(false);
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function load() {
      const pending = pendingReceipts();
      if (!token) {
        setCount(pending.length);
        return;
      }
      try {
        let next: RewardProgress;
        let confirmed = 0;
        if (pending.length) {
          const claim = await rewardRequest<{
            settled: string[];
            confirmed: number;
            progress: RewardProgress;
          }>('claim', token, 'POST', { receipts: pending.slice(0, 200) });
          if (!active) return;
          settleReceipts(claim.settled);
          next = claim.progress;
          confirmed = claim.confirmed;
          if (confirmed) setNotice(t('rewards.saved', { count: confirmed }));
          if (pending.length > 200 && claim.settled.length) timer = setTimeout(refresh, 0);
        } else next = await rewardRequest<RewardProgress>('me', token);
        if (!active) return;
        setProgress(next);
        if (next.unseen.length) {
          const { ids } = await rewardRequest<{ ids: string[] }>('seen', token, 'POST');
          if (!active || !ids.length) return;
          setNotice(
            [
              confirmed ? t('rewards.saved', { count: confirmed }) : '',
              t('rewards.unlocked', {
                names: ids.map(rewardName).join(' + '),
              }),
            ]
              .filter(Boolean)
              .join(' · '),
          );
          if (ids.includes('avatar-13') && (confirmed > 0 || (ids.length === 1 && next.total === 5))) {
            setEntrance(true);
            playSlyVoice('unlock');
          }
        }
      } catch {
        if (active && (pendingReceipts().length || failures < 3)) {
          const delay = Math.min(5000 * 2 ** failures, 60000);
          failures++;
          timer = setTimeout(load, delay);
        }
      }
    }
    function onStorage(event: StorageEvent) {
      if (event.storageArea === window.localStorage && (event.key === null || event.key.startsWith(receiptKeyPrefix))) refresh();
    }
    void load();
    window.addEventListener('storage', onStorage);
    window.addEventListener('online', refresh);
    window.addEventListener('reward-progress', refresh);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('online', refresh);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('reward-progress', refresh);
    };
  }, [token, attempt, refresh]);
  async function equip(changes: { avatarId?: string; deckId?: string; rematchRoundId?: string }) {
    if (!token) return;
    setProgress(await rewardRequest<RewardProgress>('equipment', token, 'PATCH', changes));
    if (changes.avatarId) profile?.retry();
  }
  return (
    <Rewards.Provider
      value={{
        catalog: progress?.catalog ?? catalog,
        progress,
        total: progress?.total ?? count,
        equip,
        refresh,
      }}
    >
      {notice && (
        <aside role="status" className="p-2 text-center">
          {entrance && <span aria-hidden="true" className={styles.greeting + ' ' + styles.entrance} />}{' '}
          {notice}{' '}
          <button
            onClick={() => {
              setNotice('');
              setEntrance(false);
            }}
            aria-label={t('rewards.close')}
          >
            ×
          </button>
        </aside>
      )}
      {children}
    </Rewards.Provider>
  );
}
