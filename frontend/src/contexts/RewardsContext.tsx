'use client';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useSelectedLayoutSegment } from 'next/navigation';
import AgentHueIntroduction from '@/components/AgentHueIntroduction';
import styles from '@/components/AvatarPlatform.module.css';
import { useAccount, useAccountProfile } from './AccountContext';
import { rewardRequest, type RewardProgress } from '@/lib/api';
import { pendingReceipts, receiptKeyPrefix, settleReceipts } from '@/lib/rewardReceipts';
import { useLanguage } from '@/hooks/useLanguage';
import { rewardName } from '@/lib/rewardNames';
import { t } from '@/lib/i18n';
import { getLegendaryCreature } from '@/utils/avatar';
import { playLegendaryVoice, stopLegendaryVoice } from '@/lib/legendaryVoice';

const Rewards = createContext<{
  catalog: RewardProgress['catalog'];
  progress: RewardProgress | null;
  total: number;
  setResultsVisible: (visible: boolean) => void;
  equip: (changes: { avatarId?: string; deckId?: string; rematchRoundId?: string }) => Promise<void>;
}>({
  catalog: [],
  progress: null,
  total: 0,
  setResultsVisible: () => {},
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
  useLanguage();
  const profile = useAccountProfile();
  const [resultsVisible, setResultsVisible] = useState(false);
  const canReveal = useSelectedLayoutSegment() !== 'game' || resultsVisible;
  const waitingForProfile = !!profile && !profile.profile && !profile.failed;
  useEffect(() => () => stopLegendaryVoice('unlock'), []);
  const [progress, setProgress] = useState<RewardProgress | null>(null);
  const [catalog, setCatalog] = useState<RewardProgress['catalog']>([]);
  const [count, setCount] = useState(0);
  const [entrance, setEntrance] = useState<ReturnType<typeof getLegendaryCreature>>();
  const [notice, setNotice] = useState<{ confirmed: number; ids: string[] } | null>(null);
  if (!canReveal && notice) {
    setNotice(null);
    setEntrance(undefined);
  }
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    if (!canReveal) stopLegendaryVoice('unlock');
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
          if (confirmed && canReveal) {
            setEntrance(undefined);
            setNotice({ confirmed, ids: [] });
          }
          if (pending.length > 200 && claim.settled.length) timer = setTimeout(refresh, 0);
        } else next = await rewardRequest<RewardProgress>('me', token);
        if (!active) return;
        setProgress(next);
        if (next.unseen.length && canReveal) {
          const { ids } = await rewardRequest<{ ids: string[] }>('seen', token, 'POST');
          if (!active || !ids.length) return;
          setNotice({ confirmed, ids });
          const reveal = next.catalog.filter((item) => item.kind === 'avatar' && ids.includes(item.id)).at(-1);
          const creature = getLegendaryCreature(reveal?.id);
          setEntrance(creature);
          if (creature && creature !== 'agent-hue') playLegendaryVoice(creature, 'unlock');
        }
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
  }, [token, attempt, refresh, waitingForProfile, canReveal]);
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
        setResultsVisible,
      }}
    >
      {notice && (
        <aside role="status" className="p-2 text-center">
          {entrance && entrance !== 'agent-hue' && <span data-creature={entrance} aria-hidden="true" className={styles.greeting + ' ' + styles.entrance} />}{' '}
          {[
            notice.confirmed > 0 && t('rewards.saved', { count: notice.confirmed }),
            notice.ids.length > 0 && t('rewards.unlocked', { names: notice.ids.map(rewardName).join(' + ') }),
          ].filter(Boolean).join(' · ')}{' '}
          {entrance && (entrance === 'agent-hue'
            ? <AgentHueIntroduction mode="unlock" />
            : <span>{t(`rewards.${entrance}.unlock`)} </span>)}
          <button
            onClick={() => {
              stopLegendaryVoice('unlock');
              setNotice(null);
              setEntrance(undefined);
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
