'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import Avatar from '@/components/Avatar';
import PlayingCard from '@/components/PlayingCard';
import { TUTORIAL_VARIANT } from '@/lib/tutorial/engine';
import { LESSON_PLAYERS } from '@/lib/tutorial/script';
import { cardLabel, getHalfSuitCards, halfSuitLabel, SUIT_SYMBOLS, type HalfSuitId } from '@/types/game';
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
          <p>Six players, two teams. Every other seat is on your team. Can you spot a teammate?</p>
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
          <p className={styles.feedback} role="status">{!player
            ? 'Win five of the eight half-suits to win the game.'
            : player.teamId === 1 ? 'Yes! You, Maya and Ana play together.'
            : `${player.name} is an opponent. Count two seats around from you.`}</p>
        </>}
        {slide === 1 && <>
          <p>Each suit splits at the missing 7. Tap each half-suit to see its six cards.</p>
          <div className={styles.choices} role="group" aria-label="Half-suits">
            {(['low', 'high'] as const).map(tier => (['c', 'd', 's', 'h'] as const).map(suit => {
              const id = `${tier}_${suit}`;
              return (
                <button type="button" key={id} aria-label={halfSuitLabel(id)} aria-pressed={half === id}
                  onClick={() => setHalf(id)}>
                  {tier === 'low' ? 'Low' : 'High'}
                  <span aria-hidden="true" className={styles.symbol} data-red={suit === 'd' || suit === 'h'}>
                    {SUIT_SYMBOLS[suit]}
                  </span>
                </button>
              );
            }))}
          </div>
          <figure className={styles.preview}>
            <figcaption>{halfSuitLabel(half)}</figcaption>
            <div className={styles.cards}>
              {getHalfSuitCards(half, TUTORIAL_VARIANT).map(id =>
                <PlayingCard key={id} cardId={id} size="lg" className={styles.face} />)}
            </div>
          </figure>
          <p className={styles.feedback}>To declare, name each card’s holder on your team. Get all six right to score. One mistake gives your opponents the point.</p>
        </>}
        {slide === 2 && <>
          <p>Maya holds J♣. She can ask an opponent for a missing High Club. Which card fits?</p>
          <div className={styles.cardChoices} role="group" aria-label="Choose Maya’s ask">
            {['4_c', '12_c', '11_c'].map(id => (
              <button key={id} aria-label={`Ask for ${cardLabel(id)}`} aria-pressed={id === card}
                onClick={() => setCard(id)}><PlayingCard cardId={id} size="lg" /></button>
            ))}
          </div>
          <p className={styles.feedback} role="status">{card === '4_c' ? '4♣ is a Low Club. Look for another High Club.'
            : card === '11_c' ? 'Maya already holds J♣. Pick a card she is missing.'
            : `${card ? 'Yes! ' : ''}If Raj has the card, he gives it to Maya and she asks again. If he says no, Raj takes the turn.`}</p>
        </>}
        <div className={styles.actions}>
          {slide > 0 && <button className={styles.back} onClick={() => setSlide(slide - 1)}>Back</button>}
          <button type="button" className={styles.confirm}
            onClick={() => slide === titles.length - 1 ? onDone() : setSlide(slide + 1)}>Got it</button>
        </div>
      </div>
    </dialog>
  );
}
