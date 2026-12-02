'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useRewards } from '@/contexts/RewardsContext';
import { useLanguage } from '@/hooks/useLanguage';
import type { RewardProgress } from '@/lib/api';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { playLegendaryVoice, stopLegendaryVoice } from '@/lib/legendaryVoice';
import { rewardName } from '@/lib/rewardNames';
import { getLegendaryCreature } from '@/utils/avatar';
import AccountControls from '../AccountControls';
import RewardArt, { LockIcon } from '../RewardArt';
import styles from './HomeRewards.module.css';

type Reward = RewardProgress['catalog'][number];

export default function HomeRewards() {
  useLanguage();
  const { catalog, progress, total, confirmed } = useRewards();
  const [trail, setTrail] = useState(false);
  const [later, setLater] = useState(false);
  const [selected, setSelected] = useState<Reward | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useId();
  const pending = catalog.filter(row => progress?.unseen.includes(row.id));
  const gift = selected ?? (later ? null : pending[0]);
  const open = !!gift || trail;
  const collected = catalog.filter(row => progress?.owned.includes(row.id)).length;
  const next = catalog.find(row => row.games > total);

  useEffect(() => {
    const modal = dialog.current;
    if (!open || !modal) return;
    modal.showModal();
    const button = trigger.current;
    return () => { modal.close(); button?.focus({ preventScroll: true }); };
  }, [open]);

  function _close() {
    setLater(true);
    setTrail(false);
    setSelected(null);
  }

  function _showTrail() {
    if (!dialog.current?.open) return;
    setSelected(null);
    setTrail(true);
  }

  if (!catalog.length) return null;
  return <>
    <button className={styles.trigger} ref={trigger} type="button" aria-haspopup="dialog"
      onClick={() => { setLater(true); setTrail(true); }}>
      <span aria-hidden="true" className={styles.medal}>♦</span>{t('rewards.trail')}
    </button>
    {open && <dialog ref={dialog} className={styles.dialog} aria-labelledby={title}
      onCancel={event => { event.preventDefault(); _close(); }}>
      <button type="button" className={styles.close} aria-label={t('rewards.close')} onClick={_close}>×</button>
      {gift ? <Gift key={gift.id} reward={gift} title={title} replay={!progress?.unseen.includes(gift.id)} more={!later && pending.length > 1}
        onDone={_showTrail} /> : <>
        <header className={styles.trailHeader}>
          <h2 id={title}>{t('rewards.trail')}</h2>
          <p>{t('rewards.collected', { count: collected, goal: catalog.length })}</p>
          {!progress && total >= catalog[0].games && !isAndroidBuild() &&
            <AccountControls signInOnly signInLabel={t('rewards.signEquip')} />}
        </header>
        <ol className={styles.trail}>
          {catalog.map(row => {
            const earned = !!progress?.owned.includes(row.id);
            const claimable = !progress && total >= row.games;
            const current = next?.id === row.id;
            const name = rewardName(row.id);
            return <li key={row.id} data-state={earned || claimable ? 'earned' : current ? 'next' : 'locked'}>
              <span className={styles.node} aria-label={t(claimable ? 'rewards.claimable' : earned ? 'rewards.earned' : current ? 'rewards.next' : 'rewards.locked')}>
                {earned || claimable ? '✓' : current ? '♦' : <LockIcon />}
              </span>
              <div className={styles.rowArt}><RewardArt kind={row.kind} id={row.id} /></div>
              <div className={styles.rowText}>
                <small>{t('rewards.milestone', { count: row.games })}</small>
                <strong>{name}</strong>
                {current && <>
                  <span>{t('rewards.next')} · {t('rewards.games', { completed: total, count: row.games })}</span>
                  <progress value={total} max={row.games} aria-label={name} />
                </>}
                {claimable && <span>{t('rewards.claimable')}</span>}
              </div>
              {earned && <button className={styles.replay} type="button" onClick={() => setSelected(row)}
                aria-label={progress?.unseen.includes(row.id) ? t('rewards.openGift') + ' · ' + name : t('rewards.replay', { name })}>
                <span aria-hidden="true">{progress?.unseen.includes(row.id) ? '♦' : '↻'}</span></button>}
            </li>;
          })}
        </ol>
      </>}
      {confirmed > 0 && <p role="status" className={styles.saved}>{t('rewards.saved', { count: confirmed })}</p>}
    </dialog>}
  </>;
}

function Gift({ reward, title, replay, more, onDone }: {
  reward: Reward; title: string; replay: boolean; more: boolean; onDone: () => void;
}) {
  const { acknowledge } = useRewards();
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const creature = getLegendaryCreature(reward.id);
  const deck = reward.kind === 'deck';
  const name = rewardName(reward.id);
  useEffect(() => () => stopLegendaryVoice('unlock'), []);

  async function _advance() {
    if (!opened) {
      setOpened(true);
      if (creature) playLegendaryVoice(creature, 'unlock');
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      if (!replay) await acknowledge(reward.id);
      onDone();
    } catch {
      setBusy(false);
      setFailed(true);
    }
  }
  const action = opened ? t(!replay && more ? 'rewards.nextGift' : 'rewards.trail')
    : t(deck ? 'rewards.unwrap' : 'rewards.meet');
  return <div className={styles.gift} data-open={opened} data-kind={reward.kind}>
    <p className={styles.milestone}>{t('rewards.milestone', { count: reward.games })}</p>
    <h2 id={title} aria-live="polite">{opened ? name : t(deck ? 'rewards.newDeck' : 'rewards.newAvatar')}</h2>
    <div className={styles.giftBody}>
      <div className={styles.stage}>
        <div className={styles.halo} />
        <div className={styles.prize}>
          <RewardArt id={reward.id} kind={reward.kind} mode={opened ? 'unlock' : deck ? 'preview' : 'thumbnail'} />
        </div>
        {deck && <div className={styles.parcel} aria-hidden="true">
          <div className={styles.wrapLeft} /><div className={styles.wrapRight} />
          <div className={styles.seal}>♦</div>
        </div>}
      </div>
      {opened && creature && <p className={styles.line} role="status">{t(`rewards.${creature}.unlock`)}</p>}
      {failed && <p role="alert">{t('account.saveFailed')}</p>}
      <button autoFocus type="button" disabled={busy} className={styles.action} onClick={() => void _advance()}>
        {action}</button>
    </div>
  </div>;
}
