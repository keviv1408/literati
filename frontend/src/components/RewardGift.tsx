'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { RewardProgress } from '@/lib/api';
import { isAndroidBuild, settingsPath } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { playRewardSound } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';
import { playLegendaryVoice, stopLegendaryVoice } from '@/lib/legendaryVoice';
import { rewardName } from '@/lib/rewardNames';
import { getLegendaryCreature } from '@/utils/avatar';
import RewardArt from './RewardArt';
import styles from './home/HomeRewards.module.css';

export type Reward = RewardProgress['catalog'][number];

export default function RewardGift({ reward, title, onOpen, onNext, onCollection }: {
  reward: Reward; title: string; onOpen: () => void; onNext?: () => void; onCollection?: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const creature = getLegendaryCreature(reward.id);
  const deck = reward.kind === 'deck';
  const name = rewardName(reward.id);
  const PageLink = isAndroidBuild() ? 'a' : Link;
  const stopSound = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    stopSound.current = playRewardSound('popup', () => soundManager.volume);
    return () => {
      stopSound.current?.();
      stopLegendaryVoice('unlock');
    };
  }, [reward.id]);

  function _unwrap() {
    stopSound.current?.();
    const voiced = creature && playLegendaryVoice(creature, 'unlock');
    stopSound.current = playRewardSound('unwrap', () => soundManager.volume * (voiced ? 0.3 : 1));
    onOpen();
    setOpened(true);
  }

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
      {opened ? <>
        {onCollection ? <button type="button" className={styles.action} onClick={onCollection}>
          {t('rewards.collection')}</button> : <PageLink className={styles.action} href={`${settingsPath()}?reward=${encodeURIComponent(reward.id)}#collection`}>
          {t('rewards.collection')}</PageLink>}
        {onNext && <button type="button" className={styles.nextGift} onClick={onNext}>{t('rewards.nextGift')}</button>}
      </> : <button autoFocus type="button" className={styles.action} onClick={_unwrap}>
        {t(deck ? 'rewards.unwrap' : 'rewards.meet')}</button>}
    </div>
  </div>;
}
