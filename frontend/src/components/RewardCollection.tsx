'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { useRewards } from '@/contexts/RewardsContext';
import { useAvatarPreview } from '@/hooks/useAvatarPreview';
import { useLanguage } from '@/hooks/useLanguage';
import type { RewardProgress } from '@/lib/api';
import { isAndroidBuild } from '@/lib/appPaths';
import { DEFAULT_DECK } from '@/lib/cardDeck';
import { t } from '@/lib/i18n';
import { rewardName, trailRewardName } from '@/lib/rewardNames';
import type { StoryIntroduction } from '@/lib/storyPortraits';
import { AVATAR_IDS, getAvatarCreature, getLegendaryCreature } from '@/utils/avatar';
import AccountControls from './AccountControls';
import RewardArt from './RewardArt';
import styles from './RewardCollection.module.css';

type Props = {
  initialReward?: RewardProgress['catalog'][number];
  rematchRoundId?: string;
  roomAvatar?: string | null;
  onAvatar?: (id: string) => void;
  taken?: (string | null | undefined)[];
};

export default function RewardCollection(props: Props) {
  useLanguage();
  const { confirmed } = useRewards();
  const initialRewardId = props.initialReward?.id;
  const [open, setOpen] = useState(!!initialRewardId);
  const summary = useRef<HTMLElement>(null);
  useEffect(() => {
    if (initialRewardId) summary.current?.focus();
  }, [initialRewardId]);
  return (
    <details id="collection" open={open} className="settings-disclosure @container" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary ref={summary}>{t('rewards.collection')}</summary>
      {confirmed > 0 && <p role="status">{t('rewards.saved', { count: confirmed })}</p>}
      {open && <Picker {...props} />}
    </details>
  );
}

function Picker({ initialReward, onAvatar, roomAvatar, rematchRoundId, taken = [] }: Props) {
  const { catalog, progress, total, equip } = useRewards();
  const { session } = useAccount();
  const metHere = useRef(new Set<string>());
  const playPreview = useAvatarPreview();
  const [kind, setKind] = useState<'avatar' | 'deck'>(initialReward?.kind ?? 'avatar');
  const [preview, setPreview] = useState(initialReward?.id ?? '');
  const [introduction, setIntroduction] = useState({ take: 'preview' as StoryIntroduction, replay: 0 });
  const stateId = useId();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const avatar = kind === 'avatar';
  const equipped = avatar ? progress?.equipped.avatarId : progress?.equipped.deckId ?? DEFAULT_DECK;
  const starters = avatar ? AVATAR_IDS : [DEFAULT_DECK];
  const choices = [
    ...catalog.filter(row => row.kind === kind).map(row => ({
      ...row, locked: progress ? !progress.owned.includes(row.id) : total < row.games,
    })),
    ...starters.map(id => ({ id, kind, games: 0, locked: false })),
  ];
  const available = choices.filter(choice => !choice.locked);
  const selected = available.find(choice => choice.id === preview)
    ?? available.find(choice => choice.id === equipped)
    ?? available.find(choice => choice.id === roomAvatar)
    ?? { id: starters[0], games: 0 };
  const { id, games: required } = selected;
  const name = rewardName(id);
  const legendary = getLegendaryCreature(id);
  const wearing = equipped === id && (!avatar || !onAvatar || roomAvatar === id);
  const unavailable = avatar && !legendary && taken.includes(id);

  function _preview(choice: string, replayIntroduction = false) {
    let firstMeeting = false;
    if (avatar && AVATAR_IDS.includes(choice)) {
      const key = `literati.avatar.met.${session?.user.id ?? 'guest'}.${choice}`;
      if (!metHere.current.has(key)) {
        firstMeeting = true;
        try {
          firstMeeting = !window.localStorage.getItem(key);
          if (firstMeeting) window.localStorage.setItem(key, '1');
        } catch {
          // Some browsers only allow remembering the introduction while the collection is open.
        }
        metHere.current.add(key);
      }
    }
    const take = replayIntroduction || firstMeeting ? 'unlock' : 'preview';
    setFailed(false);
    setPreview(choice);
    setIntroduction(previous => ({ take, replay: previous.replay + 1 }));
    playPreview(avatar ? getAvatarCreature(choice, '') : undefined, take);
  }

  async function _equip() {
    setBusy(true);
    setFailed(false);
    try {
      await equip(avatar ? { avatarId: id, rematchRoundId } : { deckId: id });
      if (avatar) onAvatar?.(id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className={styles.switcher} role="group" aria-label={t('rewards.collection')}>
      {(['avatar', 'deck'] as const).map(type => (
        <button type="button" key={type} aria-pressed={kind === type} onClick={() => {
          if (kind === type) return;
          playPreview();
          setKind(type);
          setPreview('');
          setFailed(false);
        }}>{t(type === 'avatar' ? 'rewards.avatars' : 'rewards.decks')}</button>
      ))}
    </div>
    <section className={styles.spotlight} aria-label={t('rewards.preview', { name })}>
      <div className={styles.portrait} key={id + introduction.replay}>
        <RewardArt id={id} kind={kind} mode={avatar && preview === id ? introduction.take : 'preview'} />
      </div>
      <div className={styles.caption}>
        <h3>{name}</h3>
        {avatar && <p>{t(`avatarRoles.${getAvatarCreature(id, '')}`)}</p>}
        {avatar && <button type="button" className={styles.replay} onClick={() => _preview(id, true)}>
          {t('rewards.replayIntroduction')}</button>}
        {wearing ? <span className={styles.wearing}><span aria-hidden="true">✓ </span><span>{t('rewards.equipped')}</span></span>
          : progress ? <button type="button" className={styles.equip} disabled={busy || unavailable}
              onClick={() => void _equip()}>{t(unavailable ? 'rewards.taken' : 'rewards.equip')}</button>
          : required > 0 && <span className={styles.progress}>
              {t('rewards.games', { completed: Math.min(total, required), count: required })}
            </span>}
        {onAvatar && !progress && required > 0 && total >= required && !isAndroidBuild() &&
          <AccountControls signInOnly signInLabel={t('rewards.signEquip')} />}
        {failed && <p role="alert">{t('account.saveFailed')}</p>}
      </div>
    </section>
    <div className={styles.grid} role="group" aria-label={t(avatar ? 'rewards.avatars' : 'rewards.decks')}>
      {choices.map(choice => {
        const label = trailRewardName(choice, !choice.locked);
        const active = !choice.locked && choice.id === equipped && (!avatar || !onAvatar || roomAvatar === choice.id);
        return (
          <button type="button" key={choice.id} disabled={choice.locked} aria-pressed={id === choice.id}
            aria-describedby={active ? stateId + choice.id : undefined}
            aria-label={choice.locked ? undefined : t('rewards.preview', { name: label })}
            onClick={() => _preview(choice.id)}>
            <div className={styles.thumb}>
              <RewardArt id={choice.id} kind={kind} mode={choice.locked ? 'locked' : 'thumbnail'} />
            </div>
            <span>{label}</span>
            {choice.locked && <span className={styles.milestone}>{t('rewards.milestone', { count: choice.games })}</span>}
            {active && <small id={stateId + choice.id}><span aria-hidden="true">✓</span><span className="sr-only">{t('rewards.equipped')}</span></small>}
          </button>
        );
      })}
    </div>
  </>;
}
