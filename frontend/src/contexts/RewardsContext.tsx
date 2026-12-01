'use client';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAccount, useAccountProfile } from './AccountContext';
import { rewardRequest, type RewardProgress } from '@/lib/api';
import { pendingReceipts, receiptKeyPrefix, settleReceipts } from '@/lib/rewardReceipts';

const Rewards = createContext<{
  catalog: RewardProgress['catalog'];
  progress: RewardProgress | null;
  total: number;
  confirmed: number;
  acknowledge: (id: string) => Promise<void>;
  refresh: () => void;
  equip: (changes: { avatarId?: string; deckId?: string; rematchRoundId?: string }) => Promise<void>;
}>({
  catalog: [],
  progress: null,
  total: 0,
  confirmed: 0,
  acknowledge: async () => {},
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
  const waitingForProfile = !!profile && !profile.profile && !profile.failed;
  const [progress, setProgress] = useState<RewardProgress | null>(null);
  const [catalog, setCatalog] = useState<RewardProgress['catalog']>([]);
  const [count, setCount] = useState(0);
  const [confirmed, setConfirmed] = useState(0);
  const acknowledged = useRef(new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    if (token && waitingForProfile) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function load() {
      const pending = pendingReceipts();
      try {
        if (!token) {
          setCount(pending.length);
          const rows = await rewardRequest<RewardProgress['catalog']>('catalog', '');
          if (active) setCatalog(rows);
          return;
        }
        let next: RewardProgress;
        if (pending.length) {
          const claim = await rewardRequest<{
            settled: string[];
            confirmed: number;
            progress: RewardProgress;
          }>('claim', token, 'POST', { receipts: pending.slice(0, 200) });
          if (!active) return;
          settleReceipts(claim.settled);
          next = claim.progress;
          if (claim.confirmed) setConfirmed(count => count + claim.confirmed);
          if (pending.length > 200 && claim.settled.length) timer = setTimeout(refresh, 0);
        } else next = await rewardRequest<RewardProgress>('me', token);
        if (!active) return;
        setProgress(next);
      } catch {
        if (active && (failures < 3 || (token && pendingReceipts().length))) {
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
  }, [token, attempt, refresh, waitingForProfile]);
  async function equip(changes: { avatarId?: string; deckId?: string; rematchRoundId?: string }) {
    if (!token) return;
    setProgress(await rewardRequest<RewardProgress>('equipment', token, 'PATCH', changes));
    if (changes.avatarId) profile?.retry();
  }
  async function acknowledge(id: string) {
    if (!token) return;
    await rewardRequest('seen/' + encodeURIComponent(id), token, 'POST');
    acknowledged.current.add(id);
    setProgress(current => current && { ...current, unseen: current.unseen.filter(item => item !== id) });
  }
  return (
    <Rewards.Provider value={{
      catalog: progress?.catalog ?? catalog,
      progress: progress && { ...progress, unseen: progress.unseen.filter(id => !acknowledged.current.has(id)) },
      total: progress?.total ?? count,
      confirmed, acknowledge, equip, refresh,
    }}>
      {children}
    </Rewards.Provider>
  );
}
