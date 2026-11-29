'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Avatar from '@/components/Avatar';
import PlayingCard from '@/components/PlayingCard';
import { TUTORIAL_VARIANT } from '@/lib/tutorial/engine';
import { PLAYERS } from '@/lib/tutorial/script';
import { cardLabel, getHalfSuitCards, halfSuitLabel, SUIT_SYMBOLS, type HalfSuitId } from '@/types/game';
import styles from './TutorialIntro.module.css';

const slides = [
  { title: <><strong className={styles.name}>Literature:</strong> a game of memory and fun</>, action: 'Lets Go!' },
  { title: 'Meet your team', action: 'Got it' },
  { title: 'What’s a half-suit?', action: 'Understood!' },
  { title: 'What can you ask for?', action: 'Try asking in a game' },
];
const exampleHand = ['2_h', '3_h', '9_s', '13_s', '11_c', '12_c'];
const missingClub = { correct: true, reason: 'Your J♣ and Q♣ let you ask for any High Club you’re missing. Raj’s ask tells you he holds at least one.' };
const askChoices = [
  { id: '8_c', ...missingClub },
  { id: '3_h', correct: false, reason: 'You already hold 3♥. Ask for a card missing from your hand.' },
  { id: '9_c', ...missingClub },
  { id: '10_d', correct: false, reason: 'A base card is a card you hold in the same half-suit. You hold no High Diamonds, so you can’t ask for 10♦.' },
];

function QuizFeedback({ id, correct, children }: { id: string; correct?: boolean; children: ReactNode }) {
  return (
    <p id={id} className={styles.feedback} data-correct={correct} role="status" aria-atomic="true">
      {correct !== undefined && <strong>{correct ? 'Correct.' : 'Incorrect.'} </strong>}{children}
    </p>
  );
}

export default function TutorialIntro({ onDone, onExit }: { onDone: () => void; onExit: () => void }) {
  const [slide, setSlide] = useState(0);
  const [seat, setSeat] = useState<string | null>(null);
  const [half, setHalf] = useState<HalfSuitId>('low_c');
  const [choice, setChoice] = useState<(typeof askChoices)[number] | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const player = PLAYERS.find(p => p.id === seat);
  const needsTeammate = slide === 1 && player?.teamId !== 1;

  useEffect(() => { title.current?.focus(); }, [slide]);

  return (
    <section className={styles.sheet}>
      <div className={styles.nav}>
        <span>How to play Literature · {slide + 1} of {slides.length}</span>
        <button type="button" aria-label="Exit tutorial" onClick={onExit}>Close</button>
      </div>
      <h2 id="intro-title" ref={title} tabIndex={-1}>{slides[slide].title}</h2>
      {slide === 0 && <>
        <p>Ask opponents for missing cards. When your team holds <strong>A–6</strong> or <strong>8–K</strong> of one suit, name who holds each card to score.</p>
        <p className={styles.goal}><strong>Win the most sets.</strong></p>
      </>}
      {slide === 1 && <>
        <p>Six players, two teams. Every other seat is on your team.</p>
        <div className={styles.seats} role="group" aria-label="Seats around the table"
          aria-describedby={needsTeammate ? 'team-prompt' : undefined}>
          {PLAYERS.map(p => (
            <button type="button" key={p.id} className={styles.seat} data-team={p.teamId}
              disabled={p.id === 'you'} aria-label={p.name} aria-pressed={seat === p.id}
              data-correct={seat === p.id ? p.teamId === 1 : undefined}
              aria-describedby={seat === p.id ? 'team-feedback' : undefined}
              onClick={() => setSeat(p.id)}>
              <Avatar displayName={p.name} avatarId={p.avatarId} variant="platform" size="sm" />
              <span>{p.name}</span>
            </button>
          ))}
        </div>
        <QuizFeedback id="team-feedback" correct={player && player.teamId === 1}>
          {!player ? 'Win five of the eight half-suits to win the game.'
            : player.teamId === 1 ? 'You, Raj and Ana collect half-suits as a team. You can’t ask your teammates for cards.'
            : `${player.name} is an opponent. Ask opponents for cards you don’t hold to help your team complete a half-suit.`}
        </QuizFeedback>
      </>}
      {slide === 2 && <>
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
        <p className={styles.feedback}>Collect a half-suit together, then declare who holds each card. The team with the most sets wins.</p>
      </>}
      {slide === 3 && <>
        <p>Raj asked your teammate for J♣ and they said no. You have the J♣.</p>
        <figure className={styles.preview}>
          <figcaption>Your hand</figcaption>
          <div className={styles.cards}>{exampleHand.map(id =>
            <PlayingCard key={id} cardId={id} size="lg" className={styles.face} />)}</div>
        </figure>
        <p>On your next turn, which card would you ask Raj for?</p>
        <div className={styles.cardChoices} role="group" aria-label="Choose your ask">
          {askChoices.map(answer => (
            <button type="button" key={answer.id} aria-label={`Ask for ${cardLabel(answer.id)}`} aria-pressed={answer === choice}
              data-correct={answer === choice ? answer.correct : undefined}
              aria-describedby={answer === choice ? 'ask-feedback' : undefined}
              onClick={() => setChoice(answer)}><PlayingCard cardId={answer.id} size="lg" /></button>
          ))}
        </div>
        <QuizFeedback id="ask-feedback" correct={choice?.correct}>{choice?.reason}</QuizFeedback>
      </>}
      <div className={styles.actions}>
        {needsTeammate && <p className={styles.prompt} id="team-prompt">Select your teammate to proceed.</p>}
        {slide > 0 && <button className={styles.back} onClick={() => setSlide(slide - 1)}>Back</button>}
        <button type="button" className={styles.confirm} disabled={needsTeammate}
          aria-describedby={needsTeammate ? 'team-prompt' : undefined}
          onClick={() => slide === slides.length - 1 ? onDone() : setSlide(slide + 1)}>
          {slides[slide].action}
        </button>
      </div>
    </section>
  );
}
