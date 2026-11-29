'use client';

import Link from 'next/link';
import { useCallback, useMemo, useState } from 'react';
import AskSpeechBubbleOverlay from '@/components/AskSpeechBubbleOverlay';
import CircularGameTable from '@/components/CircularGameTable';
import TableCardTransfer from '@/components/creatures/TableCardTransfer';
import DeclaredBooksTable from '@/components/DeclaredBooksTable';
import { TableScore } from '@/components/GameHeader';
import HalfSuitHand from '@/components/HalfSuitHand';
import InlineAskTray from '@/components/InlineAskTray';
import PlayingCard from '@/components/PlayingCard';
import { VoiceProvider } from '@/contexts/VoiceContext';
import { useAskResultAnimations } from '@/hooks/useAskResultAnimations';
import { applyStep, computeState, declareIsCorrect, TUTORIAL_VARIANT, type Step } from '@/lib/tutorial/engine';
import { LESSON_PLAYERS, LESSONS, type Lesson, type LessonId } from '@/lib/tutorial/script';
import { askPayloadFor, toGamePlayers } from '@/lib/tutorial/table';
import { cardLabel, type CardId } from '@/types/game';

const opponents = new Set(LESSON_PLAYERS.filter(player => player.teamId === 2).map(player => player.id));
const teammates = LESSON_PLAYERS.filter(player => player.teamId === 1 && player.id !== 'you');
const action = 'min-h-11 rounded-lg bg-emerald-700 px-4 py-2 font-semibold text-white hover:bg-emerald-600 disabled:opacity-40';
const secondary = 'min-h-11 rounded-lg border border-slate-500 px-3 py-2 text-sm hover:border-emerald-300';

function _name(id: string) {
  return LESSON_PLAYERS.find(player => player.id === id)?.name;
}

function LessonHand({ id, onStart }: { id: LessonId; onStart: (id: LessonId) => void }) {
  const lesson: Lesson = LESSONS[id];
  const [played, setPlayed] = useState(0);
  const [resolving, setResolving] = useState(lesson.asks[0].asker !== 'you');
  const [asking, setAsking] = useState(false);
  const [selected, setSelected] = useState<CardId | null>(null);
  const [holder, setHolder] = useState<string | null>(null);
  const [scored, setScored] = useState(false);
  const [hint, setHint] = useState('');
  const before = useMemo(() => computeState(lesson.deal, lesson.asks, played - 1, LESSON_PLAYERS), [lesson, played]);
  const next = lesson.asks[played];
  const learnerAsk = next?.asker === 'you' && !resolving;
  const declaring = !next && id === 'declaration' && !scored;
  const finished = !next && !declaring;

  const declaration: Extract<Step, { kind: 'declare' }> = {
    kind: 'declare', declarer: 'you', halfSuit: 'high_c', text: '',
    assignment: { ...Object.fromEntries(before.hands.you.map(card => [card, 'you'])), '11_c': 'maya', '12_c': holder ?? '' },
  };
  const table = scored ? applyStep(before, declaration, LESSON_PLAYERS) : before;
  const result = useMemo(() => resolving && next ? askPayloadFor(next, before) : null, [resolving, next, before]);
  const finishAsk = useCallback(() => {
    setResolving(false);
    setPlayed(count => count + 1);
  }, []);
  const { tableAsk, cardFlight, askDeniedCue, askSpeechBubble, clearAskAnimation } = useAskResultAnimations(result, {
    nextAskAnimation: result, finishAskAnimation: finishAsk, getPlayerDisplayName: _name,
  });
  const last = lesson.asks[played - 1];
  const question = resolving && next
    ? `${_name(next.asker)} ${next.asker === 'you' ? 'ask' : 'asks'} ${next.target === 'you' ? 'you' : _name(next.target)} for ${cardLabel(next.card)}.`
    : null;

  function instruction() {
    if (asking) return selected ? 'Tap an opponent to ask.' : 'Pick the card to ask for.';
    if (learnerAsk) return lesson.instruction;
    if (played === 0) return lesson.opening;
    if (resolving) return 'Watch the reply.';
    if (played === 1 && id === 'declaration') return 'Maya gets another ask. Watch what happens this time.';
    return `${_name(next.asker)} has the turn.`;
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
    setResolving(true);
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
      <div className="border-b border-emerald-800 bg-emerald-950 px-4 py-2 text-center text-sm" role="status">
        {scored ? 'High Clubs goes to your team.' : question ?? last?.text ?? lesson.opening}
      </div>
      <main className="relative flex min-h-64 flex-1 items-stretch justify-center px-2 py-2">
        <div className="game-table-space w-full">
          <CircularGameTable players={toGamePlayers(table, LESSON_PLAYERS)} myPlayerId="you" playerCount={6}
            currentTurnPlayerId={table.turn} indicatorActive={table.turn === 'you'} tableAsk={tableAsk}
            askTargetPlayerIds={asking && selected ? opponents : undefined} onAskTargetClick={askSeat}>
            {!resolving && last && !declaring && !finished ? (
              <figure className="relative flex flex-col items-center gap-1">
                <PlayingCard cardId={last.card} size="lg" />
                <figcaption className="whitespace-nowrap rounded-full bg-slate-950/90 px-2 py-0.5 text-center text-xs font-semibold text-white">
                  {last.card === '12_c' ? 'Queen of clubs' : cardLabel(last.card)}
                </figcaption>
              </figure>
            ) : <DeclaredBooksTable declaredSuits={table.declared} playerCount={6} />}
          </CircularGameTable>
          <TableCardTransfer denial={askDeniedCue} flight={cardFlight} onComplete={clearAskAnimation} />
        </div>
      </main>
      {askSpeechBubble && <AskSpeechBubbleOverlay bubble={askSpeechBubble} />}
      <footer className="hand-tray relative z-20 border-t px-3 py-3">
        <div className="mx-auto flex max-w-3xl flex-col gap-2">
          {finished ? (
            <>
              <h2 className="text-xl font-bold">{scored ? 'High Clubs, one point' : 'Hand complete'}</h2>
              <p>{lesson.takeaway}</p>
              <div className="flex flex-wrap gap-2">
                <Link href="/" className={action}>Play a game</Link>
                {id !== 'signaling' && <button className={secondary} onClick={() => onStart('signaling')}>Try signaling</button>}
                {id !== 'blocking' && <button className={secondary} onClick={() => onStart('blocking')}>Try blocking</button>}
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
                  {!learnerAsk && !resolving && <button className={action} onClick={() => setResolving(true)}>Watch the next ask</button>}
                </div>
              )}
              {hint && <div className="text-sm text-amber-200">
                <p role="status">{hint}</p>
                {declaring && <button className="mt-1 underline" onClick={() => onStart(id)}>Watch the hand again</button>}
              </div>}
              {asking ? (
                <InlineAskTray myHand={table.hands.you} variant={TUTORIAL_VARIANT} halfSuitId="high_c"
                  selectedCardIds={selected ? [selected] : []}
                  onToggleCard={card => { setSelected(card === selected ? null : card); setHint(''); }} />
              ) : (
                <HalfSuitHand hand={table.hands.you} variant={TUTORIAL_VARIANT}
                  onSelect={learnerAsk ? () => setAsking(true) : undefined} />
              )}
            </>
          )}
        </div>
      </footer>
    </div>
  );
}

export default function TutorialPage() {
  const [id, setId] = useState<LessonId>('declaration');
  const [run, setRun] = useState(0);
  return (
    <VoiceProvider roomCode={null} bearerToken={null} isGuest canJoin={false}>
      <LessonHand id={id} key={run} onStart={next => { setId(next); setRun(previous => previous + 1); }} />
    </VoiceProvider>
  );
}
