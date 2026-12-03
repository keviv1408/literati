'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { useAvatarPreview } from '@/hooks/useAvatarPreview';
import { useLanguage } from '@/hooks/useLanguage';
import type { RewardProgress } from '@/lib/api';
import { isAndroidBuild } from '@/lib/appPaths';
import { DEFAULT_DECK } from '@/lib/cardDeck';
import { t } from '@/lib/i18n';
import { avatarPreviewCaption } from '@/lib/legendaryVoice';
import { rewardName } from '@/lib/rewardNames';
import { AVATAR_IDS, getAvatarCreature, getLegendaryCreature } from '@/utils/avatar';
import AccountControls from './AccountControls';
import RewardArt, { LockIcon } from './RewardArt';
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
  const language = useLanguage();
  const playPreview = useAvatarPreview();
  const [kind, setKind] = useState<'avatar' | 'deck'>(initialReward?.kind ?? 'avatar');
  const [preview, setPreview] = useState(initialReward?.id ?? '');
  const [play, setPlay] = useState(0);
  const stateId = useId();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const avatar = kind === 'avatar';
  const equipped = avatar ? progress?.equipped.avatarId : progress?.equipped.deckId ?? DEFAULT_DECK;
  const ids = [...catalog.filter(row => row.kind === kind).map(row => row.id),
    ...(avatar ? AVATAR_IDS : [DEFAULT_DECK])];
  const id = preview || equipped || ids[0];
  const name = rewardName(id);
  const legendary = getLegendaryCreature(id);
  const caption = avatar ? avatarPreviewCaption(getAvatarCreature(id, ''), language) : undefined;
  const required = catalog.find(row => row.id === id)?.games ?? 0;
  const owned = !!progress && (!required || progress.owned.includes(id));
  const wearing = equipped === id && (!avatar || !onAvatar || roomAvatar === id);
  const unavailable = avatar && !legendary && taken.includes(id);

  function _preview(choice: string) {
    setFailed(false);
    setPreview(choice);
    setPlay(value => value + 1);
    playPreview(avatar ? getAvatarCreature(choice, '') : undefined);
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
      <div className={styles.portrait} key={id + play}>
        <RewardArt id={id} kind={kind} mode="preview" />
      </div>
      <div className={styles.caption}>
        <h3>{name}</h3>
        {caption && <p>{caption}</p>}
        {wearing ? <span className={styles.wearing}><span aria-hidden="true">✓ </span><span>{t('rewards.equipped')}</span></span>
          : owned ? <button type="button" className={styles.equip} disabled={busy || unavailable}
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
      {ids.map(choice => {
        const locked = catalog.some(row => row.id === choice) && !progress?.owned.includes(choice);
        const label = rewardName(choice);
        const active = choice === equipped && (!avatar || !onAvatar || roomAvatar === choice);
        return (
          <button type="button" key={choice} aria-pressed={id === choice}
            aria-describedby={active || locked ? stateId + choice : undefined}
            aria-label={t('rewards.preview', { name: label })} onClick={() => _preview(choice)}>
            <div className={styles.thumb}><RewardArt id={choice} kind={kind} /></div>
            <span>{label}</span>
            {active
              ? <small id={stateId + choice}><span aria-hidden="true">✓</span><span className="sr-only">{t('rewards.equipped')}</span></small>
              : locked && <small id={stateId + choice}><LockIcon /><span className="sr-only">{t('rewards.locked')}</span></small>}
          </button>
        );
      })}
    </div>
  </>;
}
