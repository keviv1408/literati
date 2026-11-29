'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import Avatar from '@/components/Avatar';
import PlayingCard from '@/components/PlayingCard';
import { TUTORIAL_VARIANT } from '@/lib/tutorial/engine';
import { LESSON_PLAYERS } from '@/lib/tutorial/script';
import { cardLabel, getHalfSuitCards, type HalfSuitId } from '@/types/game';
import styles from './TutorialIntro.module.css';

const titles = ['Meet your team', 'Find a half-suit', 'What can Maya ask for?'];

export default function TutorialIntro({ onDone }: { onDone: () => void }) {
  const [slide, setSlide] = useState(0);
  const [seat, setSeat] = useState<string | null>(null);
  const [half, setHalf] = useState<HalfSuitId>('low_c');
  const [card, setCard] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const player = LESSON_PLAYERS.find(p => p.id === seat);
  const ready = [player?.teamId === 1, half === 'high_c', card === '12_c'][slide];

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => { title.current?.focus(); }, [slide]);

  return (
    <dialog ref={dialog} className={styles.dialog} aria-labelledby="intro-title" onCancel={event => event.preventDefault()}>
      <div className={styles.sheet}>
        <div className={styles.nav}>
          <span>How to play Literature · {slide + 1} of {titles.length}</span>
          <Link href="/" aria-label="Exit tutorial">Close</Link>
        </div>
        <h2 id="intro-title" ref={title} tabIndex={-1}>{titles[slide]}</h2>
        {slide === 0 && <>
          <p>Six players, two teams. Every other seat is on your team. Tap a teammate.</p>
          <div className={styles.seats} role="group" aria-label="Seats around the table">
            {LESSON_PLAYERS.map(p => (
              <button type="button" key={p.id} className={styles.seat} data-team={p.teamId}
                disabled={p.id === 'you'} aria-label={p.name} aria-pressed={seat === p.id}
                onClick={() => setSeat(p.id)}>
                <Avatar displayName={p.name} avatarId={p.avatarId} variant="platform" size="sm" />
                <span>{p.name}</span>
              </button>
            ))}
          </div>
          <p className={styles.feedback} role="status">{player && (player.teamId === 1
            ? 'Yes! You, Maya and Ana play together. Win five of the eight half-suits to win the game.'
            : `${player.name} is an opponent. Count two seats around from you.`)}</p>
        </>}
        {slide === 1 && <>
          <p>Leave out the 7s. Each suit splits into two groups of six. Tap High Clubs to find the queen.</p>
          <div className={styles.choices} role="group" aria-label="Clubs half-suits">
            <button aria-pressed={half === 'low_c'} onClick={() => setHalf('low_c')}>Low Clubs</button>
            <button aria-pressed={half === 'high_c'} onClick={() => setHalf('high_c')}>High Clubs</button>
          </div>
          <div className={styles.cards} aria-label="Cards in this half-suit" role="group">
            {getHalfSuitCards(half, TUTORIAL_VARIANT).map(id =>
              <PlayingCard key={id} cardId={id} size="lg" className={styles.face} />)}
          </div>
          <p className={styles.feedback} role="status">{half === 'high_c'
            ? 'To declare, name each card’s holder on your team. Get all six right to score. One mistake gives your opponents the point.'
            : 'Low Clubs runs from ace to six.'}</p>
        </>}
        {slide === 2 && <>
          <p>Maya holds J♣. She can ask an opponent for a missing High Club. Which card fits?</p>
          <div className={styles.cardChoices} role="group" aria-label="Choose Maya’s ask">
            {['4_c', '12_c', '11_c'].map(id => (
              <button key={id} aria-label={`Ask for ${cardLabel(id)}`} aria-pressed={id === card}
                onClick={() => setCard(id)}><PlayingCard cardId={id} size="lg" /></button>
            ))}
          </div>
          <p className={styles.feedback} role="status">{card === '12_c'
            ? 'Yes. If Raj has Q♣, he gives it to Maya and she asks again. If he says no, Raj takes the turn.'
            : card === '4_c' ? '4♣ is a Low Club. Look for another High Club.'
            : card === '11_c' ? 'Maya already holds J♣. Pick a card she is missing.' : ''}</p>
        </>}
        <div className={styles.actions}>
          {slide > 0 && <button className={styles.back} onClick={() => setSlide(slide - 1)}>Back</button>}
          <button className={styles.confirm} disabled={!ready}
            onClick={() => slide === titles.length - 1 ? onDone() : setSlide(slide + 1)}>Got it</button>
        </div>
      </div>
    </dialog>
  );
}
