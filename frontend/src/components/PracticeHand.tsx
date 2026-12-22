'use client';

import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { trackEvent } from '@/lib/analytics';
import { t } from '@/lib/i18n';
import DeclarationDndContext, { declarationSeatCollision } from '@/components/DeclarationDndContext';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { VoiceProvider } from '@/contexts/VoiceContext';
import { useAudio } from '@/hooks/useAudio';
import { useAskResultAnimations } from '@/hooks/useAskResultAnimations';
import { useLastMoveRibbon } from '@/hooks/useLastMoveRibbon';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import { playDeclarationSuccess, unlockGameAudio } from '@/lib/audio';
import { DECLARATION_REVEAL_MS } from '@/lib/declarationSeatReveal';
import { applyStep, computeState, declareIsCorrect, sortHand, TUTORIAL_VARIANT } from '@/lib/tutorial/engine';
import type { Step } from '@/lib/tutorial/engine';
import { PRACTICE_ASKS, PRACTICE_DEAL } from '@/lib/tutorial/quickTurn';
import { PLAYERS } from '@/lib/tutorial/script';
import { askPayloadFor, toGamePlayers } from '@/lib/tutorial/table';
import { cardLabel, getHalfSuitCards } from '@/types/game';
import type { CardId, DeclarationResultPayload, HalfSuitId, GamePlayer } from '@/types/game';
import ActionModeToggle from './ActionModeToggle';
import TableVoiceControl from './TableVoiceControl';
import TableCardTransfer from '@/components/creatures/TableCardTransfer';
import HalfSuitHand from './HalfSuitHand';
import CircularGameTable from './CircularGameTable';
import WonSetGather from './WonSetGather';
import DeclarationCardReveal from './DeclarationCardReveal';
import DeclaredBooksTable from './DeclaredBooksTable';
import { TableScore } from './GameHeader';
import InlineAskTray from './InlineAskTray';
import { DeclareDragOverlay, DeclareDropSeat } from './InlineDeclare';
import InlineDeclareTray from './InlineDeclareTray';
import LastMoveDisplay from './LastMoveDisplay';
import PlayingCard from './PlayingCard';
import TutorialIntro from './TutorialIntro';
import styles from './PracticeHand.module.css';

const BOT_DELAY_MS = 4_000;
const BOT_PAUSE_AFTER_ASK_MS = 2_000;
const diamonds = getHalfSuitCards('low_d', TUTORIAL_VARIANT);
const opponents = new Set(PLAYERS.filter(p => p.teamId === 2).map(p => p.id));
const playerName = (id: string) => PLAYERS.find(p => p.id === id)?.name;

interface PracticeHandProps {
  returnTo: 'home' | 'lobby';
  onExit: () => void;
  storyAvatar?: string;
}

function PracticeHand({ returnTo, onExit, storyAvatar }: PracticeHandProps) {
  const { muted } = useAudio();
  const started = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const popupButton = useRef<HTMLButtonElement>(null);
  const instruction = useRef<HTMLSpanElement>(null);
  const [stage, setStage] = useState<'intro' | 'play' | 'done'>('intro');
  const showPopup = stage !== 'play';
  const [played, setPlayed] = useState(0);
  const [resolving, setResolving] = useState(false);
  const [declareMode, setDeclareMode] = useState(false);
  const [picker, setPicker] = useState<'ask' | 'declare' | null>(null);
  const [requested, setRequested] = useState<CardId[]>([]);
  const [assignment, setAssignment] = useState<Record<CardId, string>>({});
  const [declarationResult, setDeclarationResult] = useState<DeclarationResultPayload | null>(null);
  const [selected, setSelected] = useState<CardId | null>(null);
  const [hint, setHint] = useLocalizedMessage();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  const state = useMemo(() => computeState(PRACTICE_DEAL, PRACTICE_ASKS, played - 1, PLAYERS), [played]);
  const next = PRACTICE_ASKS[played];
  const previous = PRACTICE_ASKS[played - 1];
  const atDeclaration = !next;
  const watching = stage === 'play' && next?.asker === 'lin';
  const canAct = stage === 'play' && state.turn === 'you' && !resolving && !declarationResult;
  const declaration: Extract<Step, { kind: 'declare' }> = {
    kind: 'declare', declarer: 'you', halfSuit: 'low_d', assignment, text: '',
  };
  const table = declarationResult ? applyStep(state, declaration, PLAYERS) : state;
  const players = toGamePlayers(table);
  if (storyAvatar) {
    const viewer = players.find(player => player.playerId === 'you');
    if (viewer) viewer.avatarId = storyAvatar;
  }
  const remaining = diamonds.filter(card => !assignment[card]);
  const lastAskIndex = resolving ? played : played - 1;
  const lastAsk = useMemo(() => {
    const step = PRACTICE_ASKS[lastAskIndex];
    if (!step) return null;
    const before = computeState(PRACTICE_DEAL, PRACTICE_ASKS, lastAskIndex - 1, PLAYERS);
    return askPayloadFor(step, before);
  }, [lastAskIndex]);
  const askResult = resolving ? lastAsk : null;
  const finishAsk = useCallback(() => {
    setPlayed(count => count + 1);
    setResolving(false);
  }, []);
  const { tableAsk, cardFlight, askDeniedCue, askSpeechBubble, reactionAsk, clearAskAnimation } =
    useAskResultAnimations(askResult, {
      nextAskAnimation: askResult,
      botDelayMs: BOT_DELAY_MS,
      finishAskAnimation: finishAsk,
      getPlayerDisplayName: playerName,
    });
  const reply = useReactionBubble(reactionAsk, declarationResult, players, BOT_DELAY_MS);
  const bubble = reply ?? askSpeechBubble;
  const lastMove = useLastMoveRibbon({
    lastAsk: declarationResult ? null : lastAsk, pendingAsk: askResult, reply: reactionAsk,
    question: askSpeechBubble ? tableAsk : undefined, players,
    declaration: declarationResult,
  });

  useEffect(() => {
    dialog.current?.showModal();
    if (!started.current) {
      started.current = true;
      trackEvent('tutorial_started');
    }
  }, []);
  useEffect(() => {
    if (stage === 'play') instruction.current?.focus();
    else if (stage === 'done') popupButton.current?.focus();
  }, [stage]);
  useEffect(() => {
    if (!watching || resolving) return;
    const timer = window.setTimeout(() => setResolving(true), BOT_PAUSE_AFTER_ASK_MS);
    return () => window.clearTimeout(timer);
  }, [watching, resolving]);
  useEffect(() => {
    if (!declarationResult) return;
    const timer = window.setTimeout(() => {
      setStage('done');
      trackEvent('tutorial_finished');
    }, DECLARATION_REVEAL_MS);
    return () => window.clearTimeout(timer);
  }, [declarationResult]);

  function closePicker() {
    setDeclareMode(false);
    setPicker(null);
    setRequested([]);
    setSelected(null);
    setHint(null);
  }

  function openSuit(id: HalfSuitId) {
    if (!canAct) return;
    if (id !== 'low_d' || declareMode !== atDeclaration) {
      setHint(() => atDeclaration ? t('practice.chooseDeclare') : t('practice.chooseAsk'));
      return;
    }
    setHint(null);
    if (declareMode) {
      setAssignment(Object.fromEntries(diamonds.filter(c => state.hands.you.includes(c)).map(c => [c, 'you'])));
      setPicker('declare');
    } else {
      setPicker('ask');
    }
  }

  function askSeat(id: string) {
    if (!canAct) return;
    if (!next || requested.length !== 1 || requested[0] !== next.card || id !== next.target) {
      if (next) setHint(() => t('practice.askHint', { card: cardLabel(next.card), player: playerName(next.target) }));
      return;
    }
    closePicker();
    setResolving(true);
  }

  function assign(card: CardId, id: string) {
    if (!diamonds.includes(card) || state.hands.you.includes(card) || id === 'you' || !players.some(p => p.playerId === id && p.teamId === 1 && p.cardCount > 0)) return;
    setAssignment(previous => ({ ...previous, [card]: id }));
    setSelected(null);
    setHint(null);
  }

  function confirm() {
    if (!declareIsCorrect(state, declaration)) {
      const missed = diamonds.find(card => !state.hands[assignment[card]]?.includes(card));
      if (missed) setHint(() => t('practice.holderHint', { card: cardLabel(missed) }));
      return;
    }
    closePicker();
    setDeclarationResult({
      type: 'declaration_result', declarerId: declaration.declarer, halfSuitId: declaration.halfSuit,
      assignment, correct: true, winningTeam: 1, newTurnPlayerId: state.turn,
      get lastMove() { return t('practice.declarationMove'); },
    });
    playDeclarationSuccess();
  }

  function prompt() {
    if (hint) return hint;
    if (resolving) return t('practice.watchCard');
    if (watching) return played === 2 ? t('practice.linTurn') : t('practice.linAskAgain');
    if (picker === 'declare') {
      if (!remaining.length) return t('practice.allAssigned');
      if (selected) return t('practice.tapHolder', { card: cardLabel(selected) });
      return t('practice.assignMissing');
    }
    if (atDeclaration) return declareMode ? t('practice.pickDeclare') : t('practice.rememberHolders');
    if (declareMode) return t('practice.switchAsk');
    if (picker === 'ask') {
      const card = cardLabel(next.card);
      if (!requested.length) return t('practice.pickMissing', { card });
      if (requested.length !== 1 || requested[0] !== next.card) return t('practice.onlyCard', { card });
      if (next.target === 'lin') return t('practice.linSeat', { card });
      return t('practice.askSeat', { player: playerName(next.target) });
    }
    return played === 0 ? t('practice.firstAsk') : t('practice.askAgain');
  }

  function renderSeat(player: GamePlayer, seat: ReactNode) {
    const id = player.playerId;
    const practiceSeat = (
      <div className={styles.seat}>
        {seat}
        {id !== 'you' && (
          <div className={styles.openCards} data-above={picker === 'declare' && player.teamId === 1 || undefined} role="group" aria-label={t('practice.faceUpCards', { player: player.displayName })}>
            {sortHand(table.hands[id]).map(card => (
              <PlayingCard key={card} cardId={card} size="sm" />
            ))}
          </div>
        )}
      </div>
    );
    if (picker !== 'declare') return practiceSeat;
    return (
      <DeclareDropSeat playerId={id} name={player.displayName} isMe={id === 'you'} isOpponent={player.teamId !== 1} disabled={player.cardCount === 0}
        hasSelectedCard={!!selected} onTapZone={() => { if (selected) assign(selected, id); }}
        assignedCards={diamonds.filter(c => assignment[c] === id)}
        onRemoveCard={card => {
          setAssignment(previous => Object.fromEntries(Object.entries(previous).filter(([c]) => c !== card)));
          setSelected(null);
          setHint(null);
        }}>{practiceSeat}</DeclareDropSeat>
    );
  }

  return (
    <dialog ref={dialog} onClose={onExit} aria-label={t('practice.title')} className={styles.dialog}
      onCancel={event => { if (picker === 'ask') { event.preventDefault(); closePicker(); } }}
      aria-labelledby={stage === 'intro' ? 'intro-title' : stage === 'done' ? 'practice-popup-title' : undefined}
      aria-describedby={stage === 'done' ? 'practice-popup-rules practice-popup-note' : undefined}>
      <div inert={showPopup} aria-hidden={showPopup} className="relative isolate flex h-dvh flex-col overflow-hidden bg-gradient-to-b from-emerald-950 via-slate-900 to-slate-950" onClickCapture={event => {
        if (picker !== 'ask' || !(event.target instanceof Element)) return;
        if (!event.target.closest('.action-tray, [data-ask-targetable="true"], [data-testid="declare-drop-seat"], [role="radiogroup"]')) closePicker();
      }}>
        <header className="player-header">
          <button type="button" aria-label={t(returnTo === 'home' ? 'practice.backHome' : 'practice.backLobby')} className="header-button" onClick={() => dialog.current?.close()}>←</button>
          <TableScore scores={table.scores} myTeamId={1} />
          <span className={styles.practiceLabel}>{t('practice.label')}</span>
        </header>
        <LastMoveDisplay message={lastMove} players={players} concealed={stage === 'play' && !!declarationResult} />
        <DeclarationDndContext sensors={sensors} collisionDetection={declarationSeatCollision} autoScroll={false}
          onDragStart={() => setSelected(null)}
          onDragEnd={({ active, over }) => {
            if (over) assign(active.data.current?.cardId, String(over.id));
          }}>
          <div className="relative flex min-h-0 flex-1 items-stretch justify-center overflow-hidden px-2 py-2 sm:px-3 lg:px-5">
            <div className="game-table-space h-full w-full">
              {stage === 'play' && declarationResult && (
                <DeclarationCardReveal reveal={declarationResult} players={players} variant={TUTORIAL_VARIANT} viewerId="you" />
              )}
              <CircularGameTable storyPortraits players={players} myPlayerId="you" playerCount={6} currentTurnPlayerId={table.turn}
                indicatorActive={table.turn === 'you'} renderSeatWrapper={renderSeat} tableAsk={tableAsk}
                presentingAskerId={askResult?.askerId} pendingAskTargetId={askResult?.targetId}
                askTargetPlayerIds={requested.length ? opponents : undefined} onAskTargetClick={askSeat}>
                <DeclaredBooksTable declaredSuits={table.declared} playerCount={6} arrivingId={declarationResult?.halfSuitId} />
              </CircularGameTable>
              <TableCardTransfer denial={askDeniedCue} flight={cardFlight} onComplete={clearAskAnimation} />
              {stage === 'play' && declarationResult && <WonSetGather reveal={declarationResult} variant={TUTORIAL_VARIANT} />}
            </div>
          </div>
          <footer className="hand-tray relative z-20 border-t px-3 py-2.5 lg:px-5 lg:py-3" data-testid="practice-hand-area">
            <div className="mx-auto flex w-full max-w-[82rem] flex-col gap-2">
              {stage === 'play' && !declarationResult && picker !== 'declare' && (
                <div className="hand-status">
                  <span role="status" ref={instruction} tabIndex={-1} className="text-sm font-medium text-slate-200">{prompt()}</span>
                  {canAct && picker !== 'ask' && <ActionModeToggle declareMode={declareMode}
                    onChange={declare => { closePicker(); setDeclareMode(declare); }} />}
                </div>
              )}
              {picker === 'ask' ? (
                <InlineAskTray myHand={state.hands.you} variant={TUTORIAL_VARIANT} halfSuitId="low_d"
                  selectedCardIds={requested} onToggleCard={card => {
                    setHint(null);
                    setRequested(previous => previous.includes(card) ? previous.filter(c => c !== card) : [...previous, card]);
                  }} />
              ) : picker === 'declare' ? (
                <InlineDeclareTray halfSuitId="low_d" cards={diamonds} selectedCard={selected}
                  assignment={assignment} players={players} myPlayerId="you" instruction={prompt()}
                  isLoading={false} onConfirm={confirm} onCancel={closePicker}
                  onTapCard={card => { setHint(null); setSelected(selected === card ? null : card); }} />
              ) : (
                <HalfSuitHand hand={table.hands.you} variant={TUTORIAL_VARIANT}
                  onSelect={canAct ? openSuit : undefined}
                  newlyArrivedCardId={previous?.asker === 'you' && table.hands.you.includes(previous.card) ? previous.card : null} />
              )}
            </div>
          </footer>
          <DeclareDragOverlay />
        </DeclarationDndContext>
        <TableVoiceControl players={players} bubble={bubble} muted={muted} roomCode="tutorial"
          move={lastAsk} botDelayMs={BOT_DELAY_MS} currentTurnId={table.turn}
          declarationActive={!!declarationResult} getDisplayName={playerName} />
      </div>
      {stage === 'intro' && <div className={styles.popupOverlay}>
        <TutorialIntro onDone={() => { unlockGameAudio(); setStage('play'); }} onExit={() => dialog.current?.close()} />
      </div>}
      {stage === 'done' && (
        <div className={styles.popupOverlay}>
          <div className={styles.popup}>
            <div className={styles.wonSet} aria-hidden="true">
              {diamonds.map(card => <PlayingCard key={card} cardId={card} size="md" />)}
            </div>
            <h1 id="practice-popup-title" className={styles.resultTitle}>{t('practice.resultTitle')}</h1>
            <div id="practice-popup-rules">
              <p>{t('practice.resultCorrect')}</p>
              <p>{t('practice.resultWarning')}</p>
            </div>
            <p id="practice-popup-note" className={styles.goal}>{t('practice.haveFun')}</p>
            <button type="button" ref={popupButton} className={styles.cta} onClick={() => dialog.current?.close()}>{t(returnTo === 'home' ? 'practice.returnHome' : 'practice.returnLobby')}</button>
          </div>
        </div>
      )}
    </dialog>
  );
}

export default function PracticeSession(props: PracticeHandProps) {
  return (
    <VoiceProvider roomCode={null} bearerToken={null} isGuest canJoin={false}>
      <PracticeHand {...props} />
    </VoiceProvider>
  );
}
