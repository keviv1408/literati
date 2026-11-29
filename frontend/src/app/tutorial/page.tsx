'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AskSpeechBubbleOverlay from '@/components/AskSpeechBubbleOverlay';
import CircularGameTable from '@/components/CircularGameTable';
import TableCardTransfer from '@/components/creatures/TableCardTransfer';
import DeclaredBooksTable from '@/components/DeclaredBooksTable';
import { TableScore } from '@/components/GameHeader';
import HalfSuitHand from '@/components/HalfSuitHand';
import InlineAskTray from '@/components/InlineAskTray';
import LastMoveDisplay from '@/components/LastMoveDisplay';
import PlayingCard from '@/components/PlayingCard';
import { VoiceProvider } from '@/contexts/VoiceContext';
import { useAskResultAnimations } from '@/hooks/useAskResultAnimations';
import { useLastMoveRibbon } from '@/hooks/useLastMoveRibbon';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import { applyStep, computeState, declareIsCorrect, TUTORIAL_VARIANT, type Step } from '@/lib/tutorial/engine';
import { LESSON_PLAYERS, LESSONS, type Lesson, type LessonId } from '@/lib/tutorial/script';
import { askPayloadFor, toGamePlayers } from '@/lib/tutorial/table';
import { cardLabel, type AskResultPayload, type CardId } from '@/types/game';
import TutorialIntro from './TutorialIntro';

const TUTORIAL_BOT_DELAY_MS = 10_000;
const BOT_REPLY_PAUSE_MS = 2_000;
const opponents = new Set(LESSON_PLAYERS.filter(player => player.teamId === 2).map(player => player.id));
const teammates = LESSON_PLAYERS.filter(player => player.teamId === 1 && player.id !== 'you');
const action = 'min-h-11 rounded-lg bg-gold px-4 py-2 font-semibold text-felt hover:brightness-110 disabled:opacity-40';
const secondary = 'min-h-11 rounded-lg border border-slate-500 px-3 py-2 text-sm hover:border-emerald-300';

function _name(id: string) {
  return LESSON_PLAYERS.find(player => player.id === id)?.name;
}

function LessonHand({ id, withIntro, onStart }: { id: LessonId; withIntro: boolean; onStart: (id: LessonId) => void }) {
  const lesson: Lesson = LESSONS[id];
  const [intro, setIntro] = useState(withIntro);
  const [chooseAfterQueen, setChooseAfterQueen] = useState(withIntro);
  const [played, setPlayed] = useState(0);
  const [resolving, setResolving] = useState(false);
  const [lastMove, setLastMove] = useState<string | null>(null);
  const askStartedAt = useRef<number | null>(null);
  const [asking, setAsking] = useState(false);
  const [selected, setSelected] = useState<CardId | null>(null);
  const [holder, setHolder] = useState<string | null>(null);
  const [scored, setScored] = useState(false);
  const [hint, setHint] = useState('');
  const before = useMemo(() => computeState(lesson.deal, lesson.asks, played - 1, LESSON_PLAYERS), [lesson, played]);
  const next = lesson.asks[played];
  const choosing = chooseAfterQueen && played === 1;
  const learnerAsk = next?.asker === 'you' && !resolving;
  const declaring = !next && id === 'declaration' && !scored;
  const finished = !next && !declaring;

  const declaration: Extract<Step, { kind: 'declare' }> = {
    kind: 'declare', declarer: 'you', halfSuit: 'high_c', text: '',
    assignment: { ...Object.fromEntries(before.hands.you.map(card => [card, 'you'])), '11_c': 'maya', '12_c': holder ?? '' },
  };
  const table = scored ? applyStep(before, declaration, LESSON_PLAYERS) : before;
  const players = useMemo(() => toGamePlayers(table, LESSON_PLAYERS), [table]);
  const result = useMemo(() => resolving && next ? askPayloadFor(next, before, LESSON_PLAYERS) : null, [resolving, next, before]);
  const startAsk = useCallback(() => {
    askStartedAt.current = performance.now();
    setResolving(true);
  }, []);
  useEffect(() => {
    if (!next || next.asker === 'you' || intro || choosing || resolving) return;
    // Reading the ask counts toward the bot timer, just as it does at a live table.
    const elapsed = askStartedAt.current === null ? 0 : performance.now() - askStartedAt.current;
    const delay = Math.max(BOT_REPLY_PAUSE_MS, TUTORIAL_BOT_DELAY_MS - elapsed);
    const timer = window.setTimeout(startAsk, delay);
    return () => window.clearTimeout(timer);
  }, [next, intro, choosing, resolving, startAsk]);
  const finishAsk = useCallback((completed: AskResultPayload) => {
    setLastMove(completed.lastMove);
    setResolving(false);
    setPlayed(count => count + 1);
  }, []);
  const { tableAsk, cardFlight, askDeniedCue, askSpeechBubble, reactionAsk, clearAskAnimation } = useAskResultAnimations(result, {
    botDelayMs: TUTORIAL_BOT_DELAY_MS, nextAskAnimation: result, finishAskAnimation: finishAsk, getPlayerDisplayName: _name,
  });
  const replyBubble = useReactionBubble(reactionAsk, null, players);
  const bubble = replyBubble ?? askSpeechBubble;
  const ribbon = useLastMoveRibbon({
    lastAsk: result, pendingAsk: result, reply: reactionAsk, question: askSpeechBubble ? tableAsk : undefined,
    savedMove: scored ? 'You declared High Clubs — correct! Team 1 scores' : lastMove, players,
  });
  const last = lesson.asks[played - 1];

  function instruction() {
    if (asking) return selected ? 'Tap an opponent to ask.' : 'Pick the card to ask for.';
    if (learnerAsk) return lesson.instruction;
    if (played === 0) return lesson.opening;
    return resolving ? 'Watch who takes the next turn.' : last.text;
  }

  function askSeat(target: string) {
    if (!learnerAsk || !selected) return;
    if (selected !== next.card || target !== next.target) {
      setHint(id === 'blocking' ? 'Which card did Raj just take from Maya?' : `Try ${_name(next.target)} for ${cardLabel(next.card)}.`);
      return;
    }
    setHint('');
    setSelected(null);
    setAsking(false);
    startAsk();
  }

  function confirm() {
    if (declareIsCorrect(before, declaration)) {
      setScored(true);
      setHint('');
    } else {
      setHint('Think back to Raj’s first reply. Who received the queen?');
      setHolder(null);
    }
  }

  return (
    <div className="flex h-dvh flex-col overflow-y-auto bg-gradient-to-b from-emerald-950 via-slate-900 to-slate-950 text-slate-100" data-testid="tutorial-view">
      <header className="player-header gap-x-2">
        <Link href="/" className="header-button grid place-items-center" aria-label="Home">←</Link>
        <h1 className="font-bold">{lesson.title}</h1>
        <div className="justify-self-end"><TableScore scores={table.scores} myTeamId={1} /></div>
      </header>
      <LastMoveDisplay message={ribbon} players={players} />
      <main className="relative flex min-h-64 flex-1 items-stretch justify-center px-2 py-2">
        <div className="game-table-space w-full">
          <CircularGameTable players={players} myPlayerId="you" playerCount={6}
            currentTurnPlayerId={table.turn} indicatorActive={table.turn === 'you'} tableAsk={tableAsk}
            askTargetPlayerIds={asking && selected ? opponents : undefined} onAskTargetClick={askSeat}>
            <DeclaredBooksTable declaredSuits={table.declared} playerCount={6} />
          </CircularGameTable>
          <TableCardTransfer denial={askDeniedCue} flight={cardFlight} onComplete={clearAskAnimation} />
        </div>
      </main>
      {bubble && <AskSpeechBubbleOverlay bubble={bubble} />}
      <footer className="hand-tray relative z-20 border-t px-3 py-3">
        <div className="mx-auto flex max-w-3xl flex-col gap-2">
          {choosing ? (
            <div>
              <h2 className="text-lg font-bold">Maya has the Q♣</h2>
              <p className="text-sm">Raj handed it over. Maya keeps the turn. What would you like to practice?</p>
              <nav aria-label="Practice lessons" className="mt-2 flex flex-wrap gap-2">
                <button className={action} onClick={() => setChooseAfterQueen(false)}>Declaring</button>
                <button className={secondary} onClick={() => onStart('signaling')}>Signaling</button>
                <button className={secondary} onClick={() => onStart('blocking')}>Blocking</button>
              </nav>
            </div>
          ) : finished ? (
            <>
              <h2 className="text-xl font-bold">{scored ? 'High Clubs, one point' : 'Hand complete'}</h2>
              <p>{lesson.takeaway}</p>
              <div className="flex flex-wrap gap-2">
                <Link href="/" className={action}>Play a game</Link>
                {id !== 'signaling' && <button className={secondary} onClick={() => onStart('signaling')}>Try signaling</button>}
                {id !== 'blocking' && <button className={secondary} onClick={() => onStart('blocking')}>Try blocking</button>}
                {id !== 'declaration' && <button className={secondary} onClick={() => onStart('declaration')}>Try declaring</button>}
                <button className={secondary} onClick={() => onStart(id)}>Replay hand</button>
              </div>
            </>
          ) : (
            <>
              {declaring ? (
                <div>
                  <h2 className="text-lg font-bold">Declare High Clubs</h2>
                  <p className="text-sm">Name all six holders to score. You hold {before.hands.you.map(cardLabel).join(' ')}. Maya has the J♣ from earlier.</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <PlayingCard cardId="12_c" size="md" />
                    <fieldset className="flex gap-2">
                      <legend className="mb-1 font-semibold">Who holds the Q♣?</legend>
                      {teammates.map(player => (
                        <button key={player.id} aria-pressed={holder === player.id}
                          className={secondary + ' aria-pressed:bg-emerald-700'}
                          onClick={() => { setHolder(player.id); setHint(''); }}>{player.name}</button>
                      ))}
                    </fieldset>
                    <button className={action} disabled={!holder} onClick={confirm}>Declare High Clubs</button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium" role="status">
                    {instruction()}
                  </p>
                </div>
              )}
              {hint && <div className="text-sm text-amber-200">
                <p role="status">{hint}</p>
                {declaring && <button className="mt-1 underline" onClick={() => onStart(id)}>Watch the hand again</button>}
              </div>}
            </>
          )}
          {!finished && (asking ? (
            <InlineAskTray myHand={table.hands.you} variant={TUTORIAL_VARIANT} halfSuitId="high_c"
              selectedCardIds={selected ? [selected] : []}
              onToggleCard={card => { setSelected(card === selected ? null : card); setHint(''); }} />
          ) : (
            <HalfSuitHand hand={table.hands.you} variant={TUTORIAL_VARIANT}
              onSelect={learnerAsk ? () => setAsking(true) : undefined} />
          ))}
        </div>
      </footer>
      {intro && <TutorialIntro onDone={() => setIntro(false)} />}
    </div>
  );
}

export default function TutorialPage() {
  const [id, setId] = useState<LessonId>('declaration');
  const [run, setRun] = useState(0);
  return (
    <VoiceProvider roomCode={null} bearerToken={null} isGuest canJoin={false}>
      <LessonHand id={id} key={run} withIntro={run === 0} onStart={next => { setId(next); setRun(previous => previous + 1); }} />
    </VoiceProvider>
  );
}
