'use client';

import { t } from '@/lib/i18n';
import Translate from '@/components/Translate';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import Avatar from '@/components/Avatar';
import PlayingCard from '@/components/PlayingCard';
import { TUTORIAL_VARIANT } from '@/lib/tutorial/engine';
import { PLAYERS } from '@/lib/tutorial/script';
import { cardLabel, getHalfSuitCards, halfSuitLabel, SUIT_SYMBOLS, type HalfSuitId } from '@/types/game';
import styles from './TutorialIntro.module.css';

const slides = [
  { title: 'tutorial.welcomeTitle', action: 'tutorial.letsGo' },
  { title: 'tutorial.teamTitle', action: 'tutorial.gotIt' },
  { title: 'tutorial.halfTitle', action: 'tutorial.understood' },
  { title: 'tutorial.askTitle', action: 'tutorial.tryAsking' },
];
const exampleHand = ['2_h', '3_h', '9_s', '13_s', '11_c', '12_c'];
const missingClub = { correct: true, reason: 'tutorial.missingClub' };
const askChoices = [
  { id: '8_c', ...missingClub },
  { id: '3_h', correct: false, reason: 'tutorial.alreadyHold' },
  { id: '9_c', ...missingClub },
  { id: '10_d', correct: false, reason: 'tutorial.baseCard' },
];

function QuizFeedback({ id, correct, children }: { id: string; correct?: boolean; children: ReactNode }) {
  return (
    <p id={id} className={styles.feedback} data-correct={correct} role="status" aria-atomic="true">
      {correct !== undefined && <strong>{correct ? t('tutorial.correct') : t('tutorial.incorrect')} </strong>}{children}
    </p>
  );
}

export default function TutorialIntro({ onDone, onExit, doneLabel }: { onDone: () => void; onExit: () => void; doneLabel?: string }) {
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
        <span>{t('tutorial.progress', { current: slide + 1, total: slides.length })}</span>
        <button type="button" aria-label={t('tutorial.exit')} onClick={onExit}>{t('tutorial.close')}</button>
      </div>
      <h2 id="intro-title" ref={title} tabIndex={-1}><Translate i18nKey={slides[slide].title} components={{ strong: <strong className={styles.name} /> }} /></h2>
      {slide === 0 && <>
        <p><Translate i18nKey="tutorial.introduction" components={{ strong: <strong /> }} /></p>
        <p className={styles.goal}><strong>{t('tutorial.goal')}</strong></p>
      </>}
      {slide === 1 && <>
        <p>{t('tutorial.teamDescription')}</p>
        <div className={styles.seats} role="group" aria-label={t('tutorial.seats')}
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
          {!player ? t('tutorial.goalDetail')
            : player.teamId === 1 ? t('tutorial.teammateFeedback')
            : t('tutorial.opponentFeedback', { player: player.name })}
        </QuizFeedback>
      </>}
      {slide === 2 && <>
        <p>{t('tutorial.halfDescription')}</p>
        <div className={styles.choices} role="group" aria-label={t('tutorial.halfSuits')}>
          {(['low', 'high'] as const).map(tier => (['c', 'd', 's', 'h'] as const).map(suit => {
            const id = `${tier}_${suit}`;
            return (
              <button type="button" key={id} aria-label={halfSuitLabel(id)} aria-pressed={half === id}
                onClick={() => setHalf(id)}>
                <Translate i18nKey="tutorial.compactHalfSuit" components={{
                  tier: <>{t(tier === 'low' ? 'tutorial.low' : 'tutorial.high')}</>,
                  suit: <span aria-hidden="true" className={styles.symbol} data-red={suit === 'd' || suit === 'h'}>{SUIT_SYMBOLS[suit]}</span>,
                }} />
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
        <p className={styles.feedback}>{t('tutorial.halfFeedback')}</p>
      </>}
      {slide === 3 && <>
        <p>{t('tutorial.askScenario')}</p>
        <figure className={styles.preview}>
          <figcaption>{t('tutorial.yourHand')}</figcaption>
          <div className={styles.cards}>{exampleHand.map(id =>
            <PlayingCard key={id} cardId={id} size="lg" className={styles.face} />)}</div>
        </figure>
        <p>{t('tutorial.askQuestion')}</p>
        <div className={styles.cardChoices} role="group" aria-label={t('tutorial.chooseAsk')}>
          {askChoices.map(answer => (
            <button type="button" key={answer.id} aria-label={t('tutorial.askFor', { card: cardLabel(answer.id) })} aria-pressed={answer === choice}
              data-correct={answer === choice ? answer.correct : undefined}
              aria-describedby={answer === choice ? 'ask-feedback' : undefined}
              onClick={() => setChoice(answer)}><PlayingCard cardId={answer.id} size="lg" /></button>
          ))}
        </div>
        <QuizFeedback id="ask-feedback" correct={choice?.correct}>{choice && t(choice.reason)}</QuizFeedback>
      </>}
      <div className={styles.actions}>
        {needsTeammate && <p className={styles.prompt} id="team-prompt">{t('tutorial.selectTeammate')}</p>}
        {slide > 0 && <button className={styles.back} onClick={() => setSlide(slide - 1)}>{t('tutorial.back')}</button>}
        <button type="button" className={styles.confirm} disabled={needsTeammate}
          aria-describedby={needsTeammate ? 'team-prompt' : undefined}
          onClick={() => slide === slides.length - 1 ? onDone() : setSlide(slide + 1)}>
          {(slide === slides.length - 1 && doneLabel) || t(slides[slide].action)}
        </button>
      </div>
    </section>
  );
}
