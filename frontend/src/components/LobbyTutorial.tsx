'use client';

import { t } from '@/lib/i18n';
import CardFan from '@/components/CardFan';
import dynamic from 'next/dynamic';
import { useState } from 'react';
import styles from './PracticeHand.module.css';

const PracticeSession = dynamic(() => import('./PracticeHand'), {
  loading: () => (
    <p role="status" className="animate-delayed-reveal flex items-center justify-center gap-2 text-sm text-paper-muted">
      <CardFan compact />  {t('lobby.openingTutorial')}
    </p>
  ),
});

export default function LobbyTutorial() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={styles.entry} onClick={() => setOpen(true)}>
        <strong>{t('lobby.startTheTutorial')}</strong>
        <span>{t('lobby.under5Min')}</span>
      </button>
      {open && <PracticeSession returnTo="lobby" onExit={() => setOpen(false)} />}
    </>
  );
}
