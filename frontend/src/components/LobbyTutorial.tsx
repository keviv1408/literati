'use client';

import CardFan from '@/components/CardFan';
import dynamic from 'next/dynamic';
import { useState } from 'react';
import styles from './PracticeHand.module.css';

const PracticeSession = dynamic(() => import('./PracticeHand'), {
  loading: () => (
    <p role="status" className="animate-delayed-reveal flex items-center justify-center gap-2 text-sm text-paper-muted">
      <CardFan compact /> Opening tutorial…
    </p>
  ),
});

export default function LobbyTutorial() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={styles.entry} onClick={() => setOpen(true)}>
        <strong>Start the tutorial</strong>
        <span>Under 5 min</span>
      </button>
      {open && <PracticeSession returnTo="lobby" onExit={() => setOpen(false)} />}
    </>
  );
}
