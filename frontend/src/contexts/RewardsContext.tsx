'use client';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAccount, useAccountProfile } from './AccountContext';
import { rewardRequest, type RewardProgress } from '@/lib/api';
import { createApiErrorReport } from '@/lib/apiErrorReport';
import { guestGiftsSeen, pendingReceipts, receiptKeyPrefix, settleReceipts } from '@/lib/rewardReceipts';

const Rewards = createContext<{
  catalog: RewardProgress['catalog'];
  progress: RewardProgress | null;
  total: number;
  confirmed: number;
  acknowledge: (id: string) => void;
  refresh: () => number;
  loadedRevision: number;
  equip: (changes: { avatarId?: string; deckId?: string; rematchRoundId?: string }) => Promise<void>;
}>({
  catalog: [],
  progress: null,
  total: 0,
  confirmed: 0,
  acknowledge: () => {},
  refresh: () => 0,
  loadedRevision: -1,
  equip: async () => {},
});
export const useRewards = () => useContext(Rewards);
export function RewardsProvider({ children }: { children: ReactNode }) {
  const { session } = useAccount();
  return (
    <RewardsState key={session?.user.id ?? 'guest'} accountId={session?.user.id} token={session?.access_token}>
      {children}
    </RewardsState>
  );
}
function RewardsState({ children, accountId, token }: { children: ReactNode; accountId?: string; token?: string }) {
  const profile = useAccountProfile();
  const waitingForProfile = !!profile && !profile.profile && !profile.failed;
  const [progress, setProgress] = useState<RewardProgress | null>(null);
  const [catalog, setCatalog] = useState<RewardProgress['catalog']>([]);
  const [count, setCount] = useState(0);
  const [confirmed, setConfirmed] = useState(0);
  const acknowledged = useRef(new Set<string>());
  const seenPrefix = `literati.reward.seen.${accountId}.`;
  const _syncSeen = useCallback(async (id: string) => {
    if (!token) return;
    try {
      await rewardRequest('seen/' + encodeURIComponent(id), token, 'POST');
    } catch {
      // A refresh or reconnect retries locally seen gifts the server still lists as unseen.
    }
  }, [token]);

  const _applyProgress = useCallback((next: RewardProgress) => {
    const unseen = next.unseen.filter(id => {
      try {
        if (localStorage.getItem(seenPrefix + id)) acknowledged.current.add(id);
      } catch {}
      if (!acknowledged.current.has(id)) return true;
      void _syncSeen(id);
      return false;
    });
    setProgress({ ...next, unseen });
  }, [seenPrefix, _syncSeen]);

  const _hideGift = useCallback((id: string) => {
    acknowledged.current.add(id);
    setProgress(current => current && { ...current, unseen: current.unseen.filter(item => item !== id) });
  }, []);
  const [attempt, setAttempt] = useState(0);
  const requestedRevision = useRef(0);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const refresh = useCallback(() => {
    const revision = ++requestedRevision.current;
    setAttempt(revision);
    return revision;
  }, []);
  useEffect(() => {
    if (token && waitingForProfile) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const errors = createApiErrorReport();
    async function load() {
      const pending = pendingReceipts();
      try {
        if (!token) {
          setCount(pending.length);
          const rows = await rewardRequest<RewardProgress['catalog']>('catalog', '', 'GET', undefined, errors.record);
          if (active) {
            setCatalog(rows);
            setLoadedRevision(attempt);
          }
          return;
        }
        let next: RewardProgress;
        if (pending.length) {
          const receipts = pending.slice(0, 200);
          const seen = Object.fromEntries([...guestGiftsSeen()].filter(([, receipt]) => receipts.includes(receipt)));
          const claim = await rewardRequest<{
            settled: string[];
            confirmed: number;
            progress: RewardProgress;
          }>('claim', token, 'POST', { receipts, seen }, errors.record);
          if (!active) return;
          settleReceipts(claim.settled);
          next = claim.progress;
          if (claim.confirmed) setConfirmed(count => count + claim.confirmed);
          if (pending.length > receipts.length && claim.settled.length) {
            timer = setTimeout(refresh, 0);
            return;
          }
        } else next = await rewardRequest<RewardProgress>('me', token, 'GET', undefined, errors.record);
        if (!active) return;
        _applyProgress(next);
        setLoadedRevision(attempt);
      } catch {
        if (active && (failures < 3 || (token && pendingReceipts().length))) {
          const delay = Math.min(5000 * 2 ** failures, 60000);
          failures++;
          timer = setTimeout(load, delay);
        } else if (active) errors.finish();
      }
    }
    function onStorage(event: StorageEvent) {
      if (event.storageArea !== window.localStorage) return;
      if (event.key === null || event.key.startsWith(receiptKeyPrefix)) refresh();
      if (event.newValue && event.key?.startsWith(seenPrefix)) _hideGift(event.key.slice(seenPrefix.length));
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
  }, [token, attempt, refresh, waitingForProfile, seenPrefix, _applyProgress, _hideGift]);
  async function equip(changes: { avatarId?: string; deckId?: string; rematchRoundId?: string }) {
    if (!token) return;
    _applyProgress(await rewardRequest<RewardProgress>('equipment', token, 'PATCH', changes));
    if (changes.avatarId) profile?.retry();
  }
  function acknowledge(id: string) {
    if (!token || acknowledged.current.has(id)) return;
    try {
      localStorage.setItem(seenPrefix + id, '1');
    } catch {}
    _hideGift(id);
    void _syncSeen(id);
  }
  return (
    <Rewards.Provider value={{
      catalog: progress?.catalog ?? catalog,
      progress,
      total: progress?.total ?? count,
      confirmed, acknowledge, equip, refresh, loadedRevision,
    }}>
      {children}
    </Rewards.Provider>
  );
}
