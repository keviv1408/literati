'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { CREATURE_NAMES } from '@/components/creatures/kind';
import PlayingCard from '@/components/PlayingCard';
import TableCardTransfer from '@/components/creatures/TableCardTransfer';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';
import { playLegendaryVoice, stopLegendaryVoice } from '@/lib/legendaryVoice';
import { useLanguage } from '@/hooks/useLanguage';
import type { CardFlightState } from '@/hooks/useAskResultAnimations';
import { legendaryCaption } from '@/lib/tableVoice';
import { t } from '@/lib/i18n';
import styles from './showcase.module.css';

type Take = 'idle' | 'grab' | 'denied' | 'greeting' | 'unlock';
const cardId = '6_s';
const duration = { greeting: 2200, unlock: 3300, denied: 1500 };

export default function SirStretchalotPreview() {
  return (
    <Suspense fallback={null}>
      <PreviewEntrance />
    </Suspense>
  );
}

function PreviewEntrance() {
  const { loading } = useAccount();
  const account = useAccountProfile();
  const requested = useSearchParams().get('take');
  const entrance = requested === 'unlock' || requested === 'greeting' ? requested : 'idle';
  // Let the profile or device language resolve before an entrance can speak.
  if (entrance !== 'idle' && (loading || (account && !account.profile && !account.failed))) return null;
  return <Showcase key={entrance} entrance={entrance} />;
}

function Showcase({ entrance }: { entrance: 'idle' | 'unlock' | 'greeting' }) {
  const language = useLanguage();
  const [take, setTake] = useState<{ kind: Take; number: number }>({ kind: entrance, number: 0 });
  const [prepared, setPrepared] = useState(false);
  const readyToPlay = take.kind !== 'grab' || prepared;
  const [flight, setFlight] = useState<CardFlightState | null>(null);
  const initialLine = entrance === 'greeting' ? 'preview' : entrance === 'unlock' ? 'unlock' : null;
  const [line, setLine] = useState<'preview' | 'unlock' | null>(initialLine);
  const stage = useRef<HTMLDivElement>(null);
  const actor = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const voice = useRef<'preview' | 'unlock' | null>(null);

  function start(kind: Take) {
    if (voice.current) stopLegendaryVoice(voice.current);
    setFlight(null);
    setTake((previous) => ({ kind, number: previous.number + 1 }));
    const clip = kind === 'greeting' ? 'preview' : kind === 'unlock' ? 'unlock' : null;
    setLine(clip);
    voice.current = clip;
    if (clip) playLegendaryVoice('sir-stretchalot', clip);
  }

  useEffect(() => {
    voice.current = initialLine;
    if (initialLine) playLegendaryVoice('sir-stretchalot', initialLine);
    return () => { if (voice.current) stopLegendaryVoice(voice.current); };
  }, [initialLine]);
  useEffect(() => {
    if (take.kind === 'idle' || !readyToPlay) return;
    function grab() {
      const space = stage.current?.getBoundingClientRect();
      const from = card.current?.getBoundingClientRect();
      const to = actor.current?.getBoundingClientRect();
      if (!space || !from || !to) return;
      setFlight({
        cardId,
        askerId: 'sir',
        durationMs: 3700,
        fromX: from.left - space.left + from.width / 2,
        fromY: from.top - space.top + from.height / 2,
        toX: to.left - space.left + to.width / 2,
        toY: to.top - space.top + to.height / 2,
      });
    }
    if (take.kind === 'grab') {
      const id = requestAnimationFrame(grab);
      return () => cancelAnimationFrame(id);
    }
    const id = window.setTimeout(() => {
      setTake((previous) => ({ ...previous, kind: take.kind === 'unlock' ? 'grab' : 'idle' }));
    }, duration[take.kind]);
    return () => clearTimeout(id);
  }, [take, readyToPlay]);

  const gesture = !flight && take.kind !== 'grab' && take.kind !== 'idle' ? take.kind : undefined;
  const caption =
    line &&
    (language === 'en' ? legendaryCaption('sir-stretchalot/' + line) : t('rewards.sir-stretchalot.' + line));
  return (
    <main className={styles.page}>
      <header className={styles.nav}>
        <Link href="/">← {t('preview.back')}</Link>
        <span>{t('stretchalot.milestone')}</span>
      </header>
      <section className={styles.case} aria-labelledby="stretchalot-title">
        <div className={styles.heading}>
          <p>{t('stretchalot.legendary')}</p>
          <h1 id="stretchalot-title">{CREATURE_NAMES['sir-stretchalot']}</h1>
        </div>
        <div ref={stage} className={styles.stage}>
          <div className={styles.dial} aria-hidden="true" />
          <div className={styles.plinth} aria-hidden="true" />
          <div ref={actor} data-player-id="sir" className={styles.actor}>
            <div className={'speech-avatar ' + styles.figurine} data-creature="sir-stretchalot">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/creatures/sir-stretchalot.webp" alt={CREATURE_NAMES['sir-stretchalot']} />
              {gesture && <span key={take.number} className={styles.pose} data-gesture={gesture} />}
            </div>
          </div>
          <div ref={card} className={styles.card} style={{ visibility: flight ? 'hidden' : 'visible' }}>
            <PlayingCard cardId={cardId} />
          </div>
          <TableCardTransfer
            flight={flight}
            onReady={() => setPrepared(true)}
            onComplete={() => {
              setFlight(null);
              setTake((previous) => ({ ...previous, kind: 'idle' }));
            }}
          />
        </div>
        <div className={styles.caption} role="status" aria-live="polite">
          {caption ? <q>{caption}</q> : null}
        </div>
      </section>
      <div className={styles.controls}>
        <div className={styles.takes}>
          {(['grab', 'denied', 'greeting', 'unlock'] as const).map((kind) => (
            <button key={kind} onClick={() => start(kind)} aria-pressed={take.kind === kind}>
              {t('stretchalot.' + kind)}
            </button>
          ))}
        </div>
        <Link href="/avatar-preview?avatar=avatar-16">{t('stretchalot.table')} →</Link>
      </div>
    </main>
  );
}
