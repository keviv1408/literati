'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import type { CardFlightState } from '@/hooks/useAskResultAnimations';
import { t } from '@/lib/i18n';
import { playLegendaryVoice, stopLegendaryVoice } from '@/lib/legendaryVoice';
import { legendaryCaption } from '@/lib/tableVoice';
import Avatar from './Avatar';
import { CREATURE_NAMES } from './creatures/kind';
import TableCardTransfer from './creatures/TableCardTransfer';
import styles from './AgentHueIntroduction.module.css';

export default function AgentHueIntroduction({ mode, onClose }: {
  mode: 'preview' | 'unlock'; onClose?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const platform = useRef<HTMLDivElement>(null);
  const [flight, setFlight] = useState<CardFlightState | null>(null);
  const language = useLanguage();
  const title = useId();
  const name = CREATURE_NAMES['agent-hue'];

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    playLegendaryVoice('agent-hue', mode);
    const timer = window.setTimeout(() => {
      if (mode !== 'unlock' || !stage.current || !platform.current) return;
      const box = stage.current.getBoundingClientRect();
      const seat = platform.current.getBoundingClientRect();
      setFlight({ askerId: 'hue-reveal', cardId: '6_s', durationMs: 3050,
        fromX: box.width * 0.82, fromY: box.height * 0.30,
        toX: seat.left - box.left + seat.width / 2, toY: seat.top - box.top + seat.height / 2 });
    }, 1780);
    return () => {
      clearTimeout(timer);
      stopLegendaryVoice(mode);
      modal?.close();
    };
  }, [mode]);

  const performance = <>
    <div ref={stage} className={styles.stage} data-mode={mode}>
      <div ref={platform} data-player-id="hue-reveal" className={styles.seat}>
        <Avatar avatarId="avatar-15" displayName={name} variant="platform" className="speech-avatar" />
        <span className={styles.pose} aria-hidden="true" />
      </div>
      {mode === 'unlock' && <TableCardTransfer flight={flight} onComplete={() => setFlight(null)} />}
    </div>
    <p role="status">{language === 'en' ? legendaryCaption('agent-hue/' + mode)
      : t(`rewards.agent-hue.${mode}`)}</p>
  </>;
  if (!onClose) return <div className={styles.inline}>{performance}</div>;
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={title} onCancel={onClose}>
    <div className={styles.header}>
      <h2 id={title}>{name}</h2>
      <button type="button" aria-label={t('rewards.close')} onClick={onClose}>×</button>
    </div>
    {performance}
  </dialog>;
}
