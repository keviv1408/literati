'use client';
import { isRetiredRoomLink } from '@/lib/roomJoinInput';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import DeclarationDndContext, { declarationSeatCollision } from '@/components/DeclarationDndContext';

import Translate from '@/components/Translate';

import NotFoundPage from '@/components/NotFoundPage';
import CardFan from '@/components/CardFan';
import ReportProblem from '@/components/ReportProblem';
import BackToHomeButton from '@/components/BackToHomeButton';
import React, { useEffect, useEffectEvent, useState, useCallback, useMemo, useRef } from 'react';
import { flushSync } from 'react-dom';
import { useRouter, useSearchParams } from 'next/navigation';
import { getRoomByCode, getGameSummary, sendAsGuest, validateSession, ApiError } from '@/lib/api';
import { createApiErrorReport, ignoreRetryFailure } from '@/lib/apiErrorReport';
import { gamePath, roomPath } from '@/lib/appPaths';
import { backoffDelayMs, retryWithBackoff } from '@/lib/backoff';
import { useLastMoveRibbon } from '@/hooks/useLastMoveRibbon';
import { clearRoomMembership, saveRoomMembership } from '@/lib/roomMembership';
import { useRewards } from '@/contexts/RewardsContext';
import { useGuest } from '@/contexts/GuestContext';
import { useSafety, useSafetyStop } from '@/contexts/SafetyContext';
import { useCardDeck } from '@/hooks/useCardDeck';
import { useReconnect } from '@/hooks/useReconnect';
import { useGameSocket, type PartialSelectionPayload } from '@/hooks/useGameSocket';
import { useAudio } from '@/hooks/useAudio';
import { unlockGameAudio, watchGameAudio } from '@/lib/audio';
import { useTurnIndicator } from '@/hooks/useTurnIndicator';
import { GameProvider } from '@/contexts/GameContext';
import { VoiceProvider } from '@/contexts/VoiceContext';
import HalfSuitHand from '@/components/HalfSuitHand';
import InlineAskTray, { getAvailableAskHalfSuits } from '@/components/InlineAskTray';
import {
  DragEndEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { DeclareDragOverlay, DeclareDropSeat } from '@/components/InlineDeclare';
import InlineDeclareTray from '@/components/InlineDeclareTray';
import DeclarationProgressBanner from '@/components/DeclarationProgressBanner';
import LastMoveDisplay from '@/components/LastMoveDisplay';
import DeclarationCardReveal from '@/components/DeclarationCardReveal';
import WonSetGather from '@/components/WonSetGather';
import CircularGameTable from '@/components/CircularGameTable';
import PlayersDialog from '@/components/safety/PlayersDialog';
import RematchVotePanel from '@/components/RematchVotePanel';
import ReconnectBar from '@/components/ReconnectBar';
import RewardResults from '@/components/RewardResults';
import GameOverScreen from '@/components/GameOverScreen';
import { takeOpeningDeal, type GameRoom } from '@/lib/openingDeal';
import TableCardTransfer from '@/components/creatures/TableCardTransfer';
import { hasTableVoice } from '@/lib/tableVoice';
import TableVoiceControl from '@/components/TableVoiceControl';
import DeclaredBooksTable from '@/components/DeclaredBooksTable';
import CountdownTimer from '@/components/CountdownTimer';
import DeclarationTurnPassPrompt from '@/components/DeclarationTurnPassPrompt';
import KnowledgePanel from '@/components/KnowledgePanel';
import GameHeader from '@/components/GameHeader';
import ActionModeToggle from '@/components/ActionModeToggle';
import VoiceAudioLayer from '@/components/VoiceAudioLayer';
import { useAskResultAnimations } from '@/hooks/useAskResultAnimations';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import { cardLabel, getHalfSuitCards, halfSuitLabel, hasEnoughVoicePlayers } from '@/types/game';
import type { CardId, HalfSuitId, GameOverPayload, GameSummaryResponse, DeclaredSuit } from '@/types/game';

const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const _EMPTY_DECLARED_SUITS: DeclaredSuit[] = [];
// apiFetch has no deadline, so a stalled request would otherwise hold up the retries.
const _ROOM_LOAD_ATTEMPT_MS = 15_000;
const _SERVER_UNREACHABLE_MS = 60_000;

const VARIANT_LABEL_KEYS: Record<string, string> = {
  remove_2s: 'game.labels.remove2s',
  remove_7s: 'game.labels.remove7sClassic',
  remove_8s: 'game.labels.remove8s',
};

interface PageProps {
  params: Promise<{ 'room-id': string }>;
}

interface GameEntry {
  roomCode: string;
  openingRoom: GameRoom | null;
}

interface PendingAskBatch {
  targetPlayerId: string;
  requestedCardIds: CardId[];
  remainingCardIds: CardId[];
  awaitingResultFor: CardId | null;
  waitingForStateSync: boolean;
  lastKnownTargetCardCount: number;
}

/** The closing tray takes the focus with it, so the half-suit that opened it gets the focus back. */
function _closeTrayWithKeyboard(reset: () => void, halfSuitId: HalfSuitId | null) {
  flushSync(reset);
  // A half-suit held whole can only be declared, so back in Ask its button is off.
  (document.querySelector<HTMLElement>(`[data-half-suit="${halfSuitId}"]:enabled`)
    ?? document.querySelector<HTMLElement>('[data-testid="toggle-declare"]'))?.focus();
}

function _askPartial(halfSuitId: HalfSuitId, cardIds: CardId[]): PartialSelectionPayload {
  const cardId = cardIds[cardIds.length - 1];
  return cardId ? { flow: 'ask', halfSuitId, cardId } : { flow: 'ask', halfSuitId };
}

export default function GamePage({ params }: PageProps) {
  const retired = isRetiredRoomLink(useSearchParams());
  const [entry, setEntry] = useState<GameEntry | null>(null);
  useEffect(() => {
    if (retired) return;
    let current = true;
    params.then(({ 'room-id': id }) => {
      if (!current) return;
      const roomCode = (id ?? '').toUpperCase();
      setEntry({ roomCode, openingRoom: takeOpeningDeal(roomCode) });
    });
    return () => { current = false; };
  }, [params, retired]);

  if (retired) return <NotFoundPage />;
  if (!entry) return <LoadingView />;
  return <PlayerGame key={entry.roomCode} {...entry} />;
}

function PlayerGame({ roomCode, openingRoom }: GameEntry) {
  const language = useLanguage();
  const canShowCards = useCardDeck();
  const router = useRouter();

  const { guestSession } = useGuest();
  const { refresh: refreshRewards } = useRewards();
  const { status: reconnectStatus, sessionId, bearerToken: reconnectBearerToken, isGuest, refusal, retry: retrySession } = useReconnect();
  const { needs, ageGroup, loading: safetyLoading, refresh: refreshSafety } = useSafety();
  const [playersOpen, setPlayersOpen] = useState(false);
  const sessionRetriesRef = useRef(0);

  // Only from error: a retry from any other state would drop the game token and close the socket.
  useEffect(() => {
    if (reconnectStatus === 'ready') sessionRetriesRef.current = 0;
    if (reconnectStatus !== 'error' || refusal) return;
    const timer = setTimeout(() => {
      sessionRetriesRef.current += 1;
      retrySession();
    }, backoffDelayMs(sessionRetriesRef.current));
    return () => clearTimeout(timer);
  }, [reconnectStatus, refusal, retrySession]);

  const [room, setRoom]                   = useState(openingRoom);
  const [roomLoad, setRoomLoad] = useState<'lobby' | 'loading' | 'done'>(openingRoom ? 'lobby' : 'loading');
  const loading = roomLoad === 'loading';
  const openingDealPending = useRef(Boolean(openingRoom));
  const [roomRetrying, setRoomRetrying]   = useState(false);
  const [serverUnreachable, setServerUnreachable] = useState(false);
  const [invalidFormat, setInvalidFormat] = useState(false);
  const [notFound, setNotFound]           = useState(false);
  const gameBearerToken = reconnectStatus === 'ready' ? reconnectBearerToken : null;

  const [declareMode, setDeclareMode]     = useState(false);
  const [declareSelectedSuit, setDeclareSelectedSuit] = useState<HalfSuitId | null>(null);
  const [declareAssignment, setDeclareAssignment] = useState<Record<CardId, string>>({});
  const [declareSelectedCard, setDeclareSelectedCard] = useState<CardId | null>(null);
  const [showAskInline, setShowAskInline] = useState(false);
  const askTrayRef = useRef<HTMLDivElement | null>(null);
  const [selectedAskHalfSuit, setSelectedAskHalfSuit] = useState<HalfSuitId | null>(null);
  const [selectedAskCardIds, setSelectedAskCardIds] = useState<CardId[]>([]);
  const [actionLoading, setActionLoading] = useState(false);
  const [pendingAskBatch, setPendingAskBatch] = useState<PendingAskBatch | null>(null);
  const pendingAskBatchRef = useRef<PendingAskBatch | null>(null);
  const processedAskResultKeyRef = useRef<string | null>(null);
  const [gameOver, setGameOver]           = useState<(GameOverPayload & { rewardRevision?: number }) | null>(null);
  const [gameSummary, setGameSummary]     = useState<GameSummaryResponse | null>(null);
  const [rematchStarted, setRematchStarted] = useState(false);
  const [voteStartedAt, setVoteStartedAt]   = useState<number | undefined>(undefined);
  // ── Score flash ───────────────────────────────────────────────
  //
  // When a declaration_result arrives, briefly highlight the scoring team's
  // score in the header (1 | 2 | null). Cleared after 2 s.

  const [isDealAnimating, setIsDealAnimating] = useState(false);
  const finishOpeningDeal = useCallback(() => setIsDealAnimating(false), []);

  // ── Card flip animation (AC 33) ─────────────────────────────────
  //
  // When a successful ask arrives and the current player is the ASKER
  // (i.e. they received the card), `newlyArrivedCardId` is set to that card's
  // ID so that `CardHand` can render it with a CardFlipWrapper (back → face
  // flip animation). Cleared by `flipTimerRef` after 700 ms (animation
  // duration ~550 ms plus a small buffer).
  const [newlyArrivedCardId, setNewlyArrivedCardId] = useState<CardId | null>(null);
  const flipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!loading) return;
    if (!ROOM_CODE_RE.test(roomCode)) { setInvalidFormat(true); setRoomLoad('done'); return; }
    let attempt = 0;
    const errors = createApiErrorReport();
    const unreachableTimer = setTimeout(() => {
      errors.finish();
      setServerUnreachable(true);
    }, _SERVER_UNREACHABLE_MS);
    const cancel = retryWithBackoff(async (signal) => {
      attempt += 1;
      if (attempt > 1) setRoomRetrying(true);
      try {
        const { room: fetched } = await getRoomByCode(roomCode, signal, errors.record);
        if (signal.aborted) return false;
        clearTimeout(unreachableTimer);
        if (fetched.status === 'starting') return false;
        if (fetched.status === 'waiting') { router.replace(roomPath(fetched.code)); return true; }
        setRoom(fetched);
        setRoomLoad('done');
        return true;
      } catch (err: unknown) {
        if (signal.aborted || !(err instanceof ApiError && err.status === 404)) return false;
        clearTimeout(unreachableTimer);
        setNotFound(true);
        setRoomLoad('done');
        return true;
      }
    }, { attemptTimeoutMs: _ROOM_LOAD_ATTEMPT_MS });
    return () => {
      cancel();
      clearTimeout(unreachableTimer);
    };
  }, [roomCode, router, loading]);

  useEffect(() => {
    setGameSummary(null);
    processedAskResultKeyRef.current = null;
  }, [roomCode]);

  const isGameActive = room?.status === 'in_progress' || room?.status === 'starting' || room?.status === 'completed';

  // A new game spun up server-side with the same seats, so its game_init takes over without a reload.
  function clearPostGameState() {
    setGameOver(null);
    setGameSummary(null);
    setVoteStartedAt(undefined);
    setRematchStarted(false);
    setPlayersOpen(false);
    setRoom((prev) => prev ? { ...prev, status: 'in_progress' } : prev);
    setIsDealAnimating(false);
  }

  const {
    wsStatus, stopCode, myPlayerId, myHand, askHistory, players, gameState, variant, playerCount,
    lastAskResult, lastVisibleAskResult, nextAskAnimation, finishAskAnimation, lastDeclareResult, declarationReveal, turnTimer, declarationTimer,
    botTakeover, reclaimQueued, reconnectWindows, rematchVote, rematchDeclined, roomDissolved,
    sendAsk, sendDeclare, sendRematchVote, sendRematchInitiate, sendAbandonGame, abandonPending,
    sendPartialSelection, sendDeclareSelecting, sendClearSelection,
    declareProgress,
    eligibleNextTurnPlayerIds,
    postDeclarationHighlight, sendChooseNextTurn, sendBotSpeed,
    postDeclarationTimer, pendingTurnPassAck,
    retryNow,
    rewardReceipt,
    error: wsError,
  } = useGameSocket({
    roomCode: isGameActive ? roomCode : null,
    sessionId,
    bearerToken: gameBearerToken,
    guestRecoveryKey: isGuest ? guestSession?.sessionId ?? null : null,
    onGameOver: (payload) => {
      setGameOver({ ...payload, rewardRevision: myPlayerId ? refreshRewards() : undefined });
      setVoteStartedAt(Date.now());
    },
    onRematchStart: () => {
      setRematchStarted(true);
    },
    onRematchStarting: clearPostGameState,
    onGameInit: (status) => {
      if (roomLoad === 'lobby') setRoomLoad('done');
      // A client that was away for rematch_starting learns of the rematch from this init alone.
      if (status === 'active' && (gameOver || gameSummary || room?.status === 'completed')) clearPostGameState();
    },
  });

  useEffect(() => {
    // The room can close while the browser is navigating from the lobby.
    if (roomLoad !== 'lobby' || roomDissolved || (stopCode !== 4004 && stopCode !== 4005)) return;
    openingDealPending.current = false;
    setRoom(null);
    setRoomLoad('loading');
  }, [roomLoad, roomDissolved, stopCode]);

  const isSuspensionOver = useSafetyStop(stopCode, reconnectBearerToken, retrySession);

  const guestName = isGuest ? guestSession?.displayName : undefined;
  const guestKey = isGuest ? guestSession?.sessionId : undefined;
  // A restarted server lets a guest back in by key alone and no longer has their answer, which a rematch needs.
  const guestInDoubt = useRef(false);
  const guestCheck = useRef<Promise<boolean> | null>(null);
  /** Null when there is nothing to check. Resolves to false when the connection dropped meanwhile. */
  const _checkGuest = useCallback((): Promise<boolean> | null => {
    if (!guestInDoubt.current || !guestName || !guestKey) return null;
    if (guestCheck.current) return guestCheck.current;
    const check: Promise<boolean> = sendAsGuest({ displayName: guestName, recoveryKey: guestKey }, token => validateSession(token, ignoreRetryFailure))
      // After a failure the guest stays in doubt, and the next vote or start checks again.
      .then(() => true, () => false)
      .then(known => {
        if (guestCheck.current !== check) return false;
        guestCheck.current = null;
        guestInDoubt.current = !known;
        return true;
      });
    guestCheck.current = check;
    return check;
  }, [guestName, guestKey]);
  // A running game never depends on signing in.
  const _checkOnResults = useEffectEvent(() => { if (gameState?.status === 'completed') void _checkGuest(); });
  useEffect(() => {
    if (wsStatus === 'reconnecting') {
      guestInDoubt.current = true;
      guestCheck.current = null;
    } else if (wsStatus === 'connected') _checkOnResults();
  }, [wsStatus]);
  const yesCount = rematchVote?.yesCount ?? 0;
  useEffect(() => {
    // Someone who came back during the game and never votes keeps the seat in a rematch too.
    if (yesCount > 0) void _checkGuest();
  }, [yesCount, _checkGuest]);
  useEffect(() => {
    // Without this, one failed check on opening the page would hide voice from an adult for the whole game.
    if (wsStatus === 'connected' && !safetyLoading && ageGroup === null) void refreshSafety();
  }, [wsStatus, safetyLoading, ageGroup, refreshSafety]);
  /** Sends also when the check fails, because the server decides about the rematch and says so. */
  function _afterGuestCheck(send: () => void) {
    const check = _checkGuest();
    if (!check) send();
    else void check.then(isConnected => { if (isConnected) send(); });
  }

  useEffect(() => {
    if (roomCode && stopCode === 4014) {
      clearRoomMembership(roomCode);
      router.replace('/');
    }
  }, [roomCode, stopCode, router]);

  const awaitingAdmission = roomLoad === 'lobby' && !roomDissolved && wsStatus !== 'error' &&
    reconnectStatus !== 'no_session' && reconnectStatus !== 'session_expired';
  useEffect(() => {
    if (!awaitingAdmission) return;
    const timer = setTimeout(() => setServerUnreachable(true), _SERVER_UNREACHABLE_MS);
    return () => clearTimeout(timer);
  }, [awaitingAdmission]);

  const canSend = wsStatus === 'connected';

  useEffect(() => {
    if (!roomCode || !myPlayerId || !gameBearerToken) return;
    saveRoomMembership(roomCode, myPlayerId, 'player');
  }, [roomCode, myPlayerId, gameBearerToken]);

  const shouldLoadGameSummary = Boolean(
    roomCode &&
    (room?.status === 'completed' || gameState?.status === 'completed' || gameOver),
  );

  // A new token only loads the results again. It can be a leftover guest's, so getGameSummary finds out who asks.
  // A reconnect has no token for a moment, and that must not load them.
  const [summaryToken, setSummaryToken] = useState(gameBearerToken);
  if (gameBearerToken && gameBearerToken !== summaryToken) setSummaryToken(gameBearerToken);

  useEffect(() => {
    if (!roomCode || !shouldLoadGameSummary) return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const errors = createApiErrorReport();
    let attempt = 0;

    const loadSummary = async () => {
      attempt += 1;
      try {
        const summary = await getGameSummary(roomCode, errors.record);
        if (!cancelled) {
          setGameSummary(summary);
        }
      } catch {
        if (cancelled) return;
        if (attempt >= 5) { errors.finish(); return; }
        retryTimer = setTimeout(loadSummary, attempt === 1 ? 300 : 1000);
      }
    };

    loadSummary();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [roomCode, shouldLoadGameSummary, summaryToken]);

  const { muted, playDealSound, playAskSuccess, playAskFail, playDeclarationSuccess, playDeclarationFail } = useAudio();
  const [audioBlocked, setAudioBlocked] = useState(false);
  useEffect(() => {
    if (!muted) return watchGameAudio(setAudioBlocked);
  }, [muted]);

  const getAskBubbleCardIds = useCallback((result: { targetId: string; cardId: CardId }) => {
    const activeBatch = pendingAskBatchRef.current;
    if (
      !activeBatch ||
      activeBatch.targetPlayerId !== result.targetId ||
      activeBatch.awaitingResultFor !== result.cardId
    ) {
      return undefined;
    }

    return activeBatch.requestedCardIds;
  }, []);

  const getPlayerDisplayName = useCallback((playerId: string) => {
    return players.find((p) => p.playerId === playerId)?.displayName;
  }, [players]);

  const {
    tableAsk,
    cardFlight,
    askDeniedCue,
    askSpeechBubble,
    reactionAsk,
    clearAskAnimation,
  } = useAskResultAnimations(myPlayerId ? lastVisibleAskResult : null, {
    nextAskAnimation: myPlayerId ? nextAskAnimation : null,
    finishAskAnimation,
    botDelayMs: gameState?.botDelayMs,
    getAskBubbleCardIds,
    getPlayerDisplayName,
  });
  // A block changes the seats at once, but the votes only with the next vote.
  const shownVote = rematchVote && {
    ...rematchVote,
    playerVotes: rematchVote.playerVotes.map(vote => ({ ...vote, displayName: getPlayerDisplayName(vote.playerId) ?? vote.displayName })),
  };
  const reactionBubble = useReactionBubble(reactionAsk, lastAskResult ? null : lastDeclareResult, players, gameState?.botDelayMs);
  const speechBubble = reactionBubble ?? askSpeechBubble;

  const playReply = useCallback((success: boolean) => {
    if (success) playAskSuccess();
    else playAskFail();
  }, [playAskSuccess, playAskFail]);
  const currentLastMoveMessage = useLastMoveRibbon({
    lastAsk: myPlayerId ? lastAskResult : null, pendingAsk: nextAskAnimation, reply: reactionAsk,
    question: askSpeechBubble ? tableAsk : undefined,
    savedMove: gameState?.lastMove, savedDetails: gameState?.lastMoveDetails,
    declaration: lastDeclareResult, players, onReply: !hasTableVoice(language) || tableAsk?.isBatch ? playReply : undefined,
  });

  const updatePendingAskBatch = useCallback((nextBatch: PendingAskBatch | null) => {
    pendingAskBatchRef.current = nextBatch;
    setPendingAskBatch(nextBatch);
  }, []);

  useEffect(() => {
    // The hook nulls the result on a reconnect, so an identical next result is a new ask, not a replay.
    if (!lastAskResult) processedAskResultKeyRef.current = null;
    if (lastAskResult) {
      const askResultKey = [
        lastAskResult.askerId,
        lastAskResult.targetId,
        lastAskResult.cardId,
        lastAskResult.success ? '1' : '0',
        lastAskResult.newTurnPlayerId,
      ].join('|');
      if (processedAskResultKeyRef.current === askResultKey) return;
      processedAskResultKeyRef.current = askResultKey;

      if (lastAskResult.success) {
        // ── Card flip animation ────────────────────────
        // When the CURRENT PLAYER received the card (they were the asker),
        // trigger the flip animation so the newly arrived card reveals itself
        // by flipping from card-back to card-face in their hand.
        //
        // The flight animation ends at ~1.5 s; the flip animation
        // starts immediately when the card appears in the hand (via hand_update
        // which arrives roughly simultaneously with ask_result). The 700 ms
        // timer provides a small buffer past the 550 ms CSS animation duration.
        if (lastAskResult.askerId === myPlayerId) {
          if (flipTimerRef.current) clearTimeout(flipTimerRef.current);
          setNewlyArrivedCardId(lastAskResult.cardId);
          flipTimerRef.current = setTimeout(() => setNewlyArrivedCardId(null), 700);
        }
      }
      setSelectedAskCardIds([]);
      setSelectedAskHalfSuit(null);
      setShowAskInline(false);

      const activeBatch = pendingAskBatchRef.current;
      const isMatchingBatch = Boolean(
        activeBatch &&
        lastAskResult.askerId === myPlayerId &&
        lastAskResult.targetId === activeBatch.targetPlayerId &&
        lastAskResult.cardId === activeBatch.awaitingResultFor,
      );

      if (!isMatchingBatch || !activeBatch) {
        updatePendingAskBatch(null);
        setActionLoading(false);
        return;
      }

      const shouldContinue =
        lastAskResult.success &&
        lastAskResult.newTurnPlayerId === myPlayerId &&
        activeBatch.remainingCardIds.length > 0;

      if (shouldContinue) {
        updatePendingAskBatch({
          ...activeBatch,
          awaitingResultFor: null,
          waitingForStateSync: true,
          lastKnownTargetCardCount: Math.max(0, activeBatch.lastKnownTargetCardCount - 1),
        });
        return;
      }

      updatePendingAskBatch(null);
      setActionLoading(false);
    }
  }, [lastAskResult, myPlayerId, updatePendingAskBatch]);

  useEffect(() => {
    if (lastDeclareResult) {
      if (lastDeclareResult.correct) playDeclarationSuccess();
      else playDeclarationFail();
      updatePendingAskBatch(null);
      setActionLoading(false);
      setDeclareMode(false);
      setDeclareSelectedSuit(null);
      setDeclareAssignment({});
      setDeclareSelectedCard(null);
      setSelectedAskCardIds([]);
      setSelectedAskHalfSuit(null);
      setShowAskInline(false);
    }
  }, [lastDeclareResult, playDeclarationSuccess, playDeclarationFail, updatePendingAskBatch]);

  useEffect(() => {
    if (!openingDealPending.current || !canShowCards || !myPlayerId || !myHand.length) return;
    openingDealPending.current = false;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    setIsDealAnimating(true);
    playDealSound();
  }, [canShowCards, myPlayerId, myHand.length, playDealSound]);

  // Redirect to room lobby when rematch is accepted
  useEffect(() => {
    if (rematchStarted && roomCode) {
      router.replace(roomPath(roomCode));
    }
  }, [rematchStarted, roomCode, router]);

  // ── Client-side turn timer expiry guard ────────────────────────────────────
  //
  // When the server-side 30-second turn timer expires, the server auto-executes
  // a move (ask or declare) via bot logic and then sends `ask_result` or
  // `declaration_result`. Those events are handled by the existing effects
  // above that close the modals via setSelectedCard(null) / setDeclareMode(false).
  //
  // However, there can be a brief gap (network latency + WS send queue) between
  // the server auto-move and the client receiving the result. This effect
  // mirrors the server expiry on the client: once `turnTimer.expiresAt` passes
  // it proactively closes any open ask/declare modals and resets loading state,
  // so the UI feels instant even before the result arrives from the server.
  //
  // It does NOT send any message to the server — the server is authoritative.
  //
  // Keyed on the live deadline so the timeout is reset whenever the server
  // sends a new `turn_timer`, or a `declaration_timer` that replaces it.
  const turnDeadline = declarationTimer ?? turnTimer;
  useEffect(() => {
    // A backend restart gives the turn a fresh deadline, so the old one must not close trays during a drop.
    if (!turnDeadline || !canSend) return;

    const remaining = Math.max(0, turnDeadline.expiresAt - Date.now());

    const t = setTimeout(() => {
      setSelectedAskCardIds([]);
      setSelectedAskHalfSuit(null);
      setDeclareMode(false);
      setDeclareSelectedSuit(null);
      setDeclareAssignment({});
      setDeclareSelectedCard(null);
      setShowAskInline(false);
      updatePendingAskBatch(null);
      setActionLoading(false);
    }, remaining);

    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnDeadline?.expiresAt, canSend]);

  const myPlayer          = players.find((p) => p.playerId === myPlayerId) ?? null;
  const myTeamId          = myPlayer?.teamId ?? null;
  const presentingAskerId = nextAskAnimation?.askerId ?? gameState?.askHandoffFrom;
  const handoffPending = Boolean(gameState?.askHandoffFrom || nextAskAnimation);
  const isMyTurn = Boolean(myPlayerId && gameState?.currentTurnPlayerId === myPlayerId && !handoffPending);

  // `useTurnIndicator` manages the glow + turn-start chime:
  // • plays a single chime on the false → true transition (turn starts)
  // • `clearIndicator()` immediately suppresses the glow when the player
  // submits an ask or declaration
  const { indicatorActive, clearIndicator } = useTurnIndicator(
    isMyTurn ?? false, turnTimer?.playerId === myPlayerId ? turnTimer.expiresAt : null,
  );

  const currentTurnPlayer = gameState?.currentTurnPlayerId
    ? players.find((p) => p.playerId === gameState.currentTurnPlayerId)
    : null;
  const resolvedVariant = variant ?? room?.card_removal_variant ?? 'remove_7s';
  const declaredSuits = gameState?.declaredSuits ?? _EMPTY_DECLARED_SUITS;
  const availableAskHalfSuits = getAvailableAskHalfSuits(myHand, declaredSuits, resolvedVariant);
  const validAskTargetIds = new Set(
    players
      .filter((player) => player.teamId !== myTeamId && player.cardCount > 0 && !player.isEliminated)
      .map((player) => player.playerId),
  );

  const declareTeammateIds = useMemo(() => players
    .filter(p => p.teamId === myTeamId && p.playerId !== myPlayerId && p.cardCount > 0 && !p.isEliminated)
    .sort((a, b) => a.seatIndex - b.seatIndex)
    .map(p => p.playerId), [players, myTeamId, myPlayerId]);

  const resetAskMode = useCallback(() => {
    if (selectedAskHalfSuit) {
      sendClearSelection();
    }
    setShowAskInline(false);
    setSelectedAskHalfSuit(null);
    setSelectedAskCardIds([]);
  }, [selectedAskHalfSuit, sendClearSelection]);

  const resetDeclareMode = useCallback(() => {
    if (declareSelectedSuit) {
      sendDeclareSelecting(undefined);
    }
    setDeclareMode(false);
    setDeclareSelectedSuit(null);
    setDeclareAssignment({});
    setDeclareSelectedCard(null);
  }, [declareSelectedSuit, sendDeclareSelecting]);

  const handKey = [...myHand].sort().join(',');
  const declaredKey = declaredSuits.map((d) => d.halfSuitId).sort().join(',');
  const lastWsStatusRef = useRef(wsStatus);
  const moveCount = gameState?.moveCount;
  const beforeDropRef = useRef<{ isMyTurn: boolean; handKey: string; declaredKey: string; moveCount?: number } | null>(null);

  useEffect(() => {
    const previous = lastWsStatusRef.current;
    lastWsStatusRef.current = wsStatus;
    if (previous === wsStatus) return;

    if (previous === 'connected') {
      beforeDropRef.current = { isMyTurn, handKey, declaredKey, moveCount };
      // A send in flight may never get its result; the next game_init shows whether it landed.
      updatePendingAskBatch(null);
      setActionLoading(false);
      return;
    }

    const beforeDrop = beforeDropRef.current;
    if (wsStatus !== 'connected' || !beforeDrop) return;
    beforeDropRef.current = null;
    // Nobody else can act on the player's own turn, so the same hand on that turn keeps every selection valid.
    if (beforeDrop.isMyTurn && isMyTurn && beforeDrop.moveCount === moveCount &&
        beforeDrop.handKey === handKey && beforeDrop.declaredKey === declaredKey) {
      // The server drops its copy when the seat reconnects, so only what the page still shows can run at timeout.
      if (selectedAskHalfSuit) sendPartialSelection(_askPartial(selectedAskHalfSuit, selectedAskCardIds));
      if (declareSelectedSuit) {
        sendDeclareSelecting(declareSelectedSuit);
      }
      return;
    }
    resetAskMode();
    resetDeclareMode();
  }, [
    wsStatus, isMyTurn, handKey, declaredKey, moveCount, resetAskMode, resetDeclareMode, updatePendingAskBatch,
    selectedAskHalfSuit, selectedAskCardIds, declareSelectedSuit,
    sendPartialSelection, sendDeclareSelecting,
  ]);

  const cancelDeclare = useCallback((byKeyboard: boolean) => {
    if (byKeyboard) _closeTrayWithKeyboard(resetDeclareMode, declareSelectedSuit);
    else resetDeclareMode();
  }, [resetDeclareMode, declareSelectedSuit]);

  // The result covers seats that the next move needs, so it can be put away before its time is up.
  const [closedReveal, setClosedReveal] = useState<typeof declarationReveal>(null);
  const openReveal = declarationReveal === closedReveal ? null : declarationReveal;
  const revealTappedAt = useRef(-Infinity);
  const closeReveal = useCallback(() => setClosedReveal(declarationReveal), [declarationReveal]);

  const handleAskHalfSuitSelect = useCallback((halfSuitId: HalfSuitId) => {
    if (!availableAskHalfSuits.includes(halfSuitId)) return;
    setShowAskInline(true);
    setSelectedAskHalfSuit(halfSuitId);
    setSelectedAskCardIds([]);
    resetDeclareMode();
    sendPartialSelection({ flow: 'ask', halfSuitId });
  }, [availableAskHalfSuits, sendPartialSelection, resetDeclareMode]);

  const handleDeclareHalfSuitSelect = useCallback((halfSuitId: HalfSuitId) => {
    // Check this suit hasn't already been declared
    const declaredIds = new Set(declaredSuits.map((d: DeclaredSuit) => d.halfSuitId));
    if (declaredIds.has(halfSuitId)) return;

    // Check we hold at least 1 card from this half-suit
    const suitCards = getHalfSuitCards(halfSuitId, resolvedVariant);
    const myCardsInSuit = suitCards.filter((c: CardId) => myHand.includes(c));
    if (myCardsInSuit.length === 0) return;

    // Initialize assignment — hand cards auto-assigned to self
    const initial: Record<CardId, string> = {};
    for (const card of suitCards) {
      if (myHand.includes(card)) {
        initial[card] = myPlayerId!;
      }
    }

    setDeclareSelectedSuit(halfSuitId);
    setDeclareAssignment(initial);
    setDeclareSelectedCard(null);
    closeReveal();

    sendDeclareSelecting(halfSuitId);
  }, [resolvedVariant, declaredSuits, myHand, myPlayerId, sendDeclareSelecting, closeReveal]);

  // ── Inline declare: DnD sensors ──────────────────────────────
  const declareSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
  );

  // ── Inline declare: DnD handlers ────────────────────────────
  const assignDeclareCard = useCallback((cardId: CardId, playerId: string) => {
    if (!canSend || actionLoading || !declareSelectedSuit || myHand.includes(cardId)) return;
    if (!declareTeammateIds.includes(playerId)) return;
    if (declareAssignment[cardId] !== playerId) {
      const next = { ...declareAssignment, [cardId]: playerId };
      setDeclareAssignment(next);
    }
    setDeclareSelectedCard(null);
  }, [canSend, actionLoading, declareSelectedSuit, myHand, declareTeammateIds, declareAssignment]);

  const handleDeclareDragEnd = useCallback(({ active, over }: DragEndEvent) => {
    if (over) assignDeclareCard(active.data.current?.cardId, String(over.id));
  }, [assignDeclareCard]);

  const handleDeclareTapCard = useCallback((cardId: CardId) => {
    if (!canSend || actionLoading || myHand.includes(cardId)) return;
    setDeclareSelectedCard((prev) => (prev === cardId ? null : cardId));
  }, [canSend, actionLoading, myHand]);

  const handleDeclareRemoveCard = useCallback((cardId: CardId) => {
    if (!canSend || actionLoading || !declareSelectedSuit || myHand.includes(cardId)) return;
    const next = { ...declareAssignment };
    delete next[cardId];
    setDeclareAssignment(next);
  }, [canSend, actionLoading, declareSelectedSuit, myHand, declareAssignment]);

  const handleDeclareConfirm = useCallback(() => {
    if (!canSend || !declareSelectedSuit || actionLoading) return;
    const suitCards = getHalfSuitCards(declareSelectedSuit, resolvedVariant);
    const isComplete = suitCards.length > 0 && suitCards.every((c: CardId) => declareAssignment[c]);
    if (!isComplete) return;
    setActionLoading(true);
    clearIndicator();
    sendDeclare(declareSelectedSuit, declareAssignment);
  }, [canSend, declareSelectedSuit, actionLoading, resolvedVariant, declareAssignment, clearIndicator, sendDeclare]);

  // ── Inline declare: derived data ─────────────────────────────
  const declareSuitCards = declareSelectedSuit ? getHalfSuitCards(declareSelectedSuit, resolvedVariant) : [];

  const handleAskCardToggle = useCallback((cardId: CardId) => {
    if (!canSend || !selectedAskHalfSuit) return;
    const next = selectedAskCardIds.includes(cardId)
      ? selectedAskCardIds.filter((id) => id !== cardId)
      : [...selectedAskCardIds, cardId];
    setSelectedAskCardIds(next);
    closeReveal();
    sendPartialSelection(_askPartial(selectedAskHalfSuit, next));
  }, [canSend, selectedAskCardIds, selectedAskHalfSuit, sendPartialSelection, closeReveal]);

  useEffect(() => {
    if (!showAskInline || !selectedAskHalfSuit) return;

    const handleOutsideClick = (event: MouseEvent) => {
      if (!canSend) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (askTrayRef.current?.contains(target) || target.closest('[data-memory-hints]')) return;
      if (target.closest('[data-testid="ws-reconnecting-banner"], .declaration-reveal')) return;
      if (selectedAskCardIds.length > 0 && target.closest('[data-ask-targetable="true"]')) return;
      resetAskMode();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[data-memory-hints] [aria-expanded="true"]')) return;
      event.preventDefault();
      _closeTrayWithKeyboard(resetAskMode, selectedAskHalfSuit);
    };

    document.addEventListener('click', handleOutsideClick, true);
    // Capture: open hints are still marked open here, whichever listener was added first.
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('click', handleOutsideClick, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [canSend, resetAskMode, selectedAskCardIds.length, selectedAskHalfSuit, showAskInline]);

  // ── Post-declaration seat highlight ───────────────────────────
  //
  // After a correct declaration, `postDeclarationHighlight` carries the set of
  // same-team player IDs eligible to receive the turn. All clients see the
  // cyan seat rings (informational); only the current turn player gets a click
  // handler to redirect the turn via `choose_next_turn`.
  const highlightedPlayerIds = postDeclarationHighlight
    ? new Set(postDeclarationHighlight.eligibleSameTeamIds)
    : undefined;

  // Only the current turn player (typically the declarant) can click a seat.
  // Other clients see the highlight as read-only visual feedback.
  const [chosenNextId, setChosenNextId] = useState<string | null>(null);
  const handleChooseNextTurnSeat = useCallback(
    (chosenPlayerId: string) => {
      // The second tap of a double tap on the result lands on the seat behind it.
      if (performance.now() - revealTappedAt.current < 400) return;
      setChosenNextId(chosenPlayerId);
      sendChooseNextTurn(chosenPlayerId);
    },
    [sendChooseNextTurn],
  );

  // Pass the click handler only when: highlights are active AND the local
  // player is the one with the current turn (i.e., the declarant).
  const seatClickHandler =
    highlightedPlayerIds &&
    isMyTurn &&
    canSend &&
    gameState?.currentTurnPlayerId === myPlayerId
      ? handleChooseNextTurnSeat
      : undefined;

  const isSelectingNextTurn = postDeclarationHighlight !== null || pendingTurnPassAck;
  const isTurnPassMode = isMyTurn && isSelectingNextTurn;
  const showDeclareTray = declareMode && !!declareSelectedSuit && isMyTurn && !isTurnPassMode;

  const handleAsk = useCallback((targetId: string, cardId: CardId, batchCardIds?: CardId[]) => {
    setActionLoading(true);
    // Immediately clear the turn indicator so the glow and audio repeat
    // stop as soon as the player submits — before the server responds.
    clearIndicator();
    sendAsk(targetId, cardId, batchCardIds);
  }, [clearIndicator, sendAsk]);

  const handleAskTargetSeat = useCallback((targetPlayerId: string) => {
    if (!isMyTurn || !canSend || selectedAskCardIds.length === 0 || actionLoading) return;
    const targetPlayer = players.find((player) => player.playerId === targetPlayerId);
    const [firstCardId, ...remainingCardIds] = selectedAskCardIds;
    if (!firstCardId || !targetPlayer) return;

    resetAskMode();
    updatePendingAskBatch({
      targetPlayerId,
      requestedCardIds: [firstCardId, ...remainingCardIds],
      remainingCardIds,
      awaitingResultFor: firstCardId,
      waitingForStateSync: false,
      lastKnownTargetCardCount: targetPlayer.cardCount,
    });
    handleAsk(targetPlayerId, firstCardId, [firstCardId, ...remainingCardIds]);
  }, [isMyTurn, canSend, actionLoading, handleAsk, players, resetAskMode, selectedAskCardIds, updatePendingAskBatch]);

  useEffect(() => {
    if (!pendingAskBatch?.waitingForStateSync || pendingAskBatch.awaitingResultFor) return;
    if (gameState?.currentTurnPlayerId !== myPlayerId) {
      updatePendingAskBatch(null);
      setActionLoading(false);
      return;
    }

    const targetPlayer = players.find((player) => player.playerId === pendingAskBatch.targetPlayerId);
    if (!targetPlayer) {
      updatePendingAskBatch(null);
      setActionLoading(false);
      return;
    }

    if (targetPlayer.cardCount !== pendingAskBatch.lastKnownTargetCardCount) return;
    if (targetPlayer.cardCount <= 0) {
      updatePendingAskBatch(null);
      setActionLoading(false);
      return;
    }

    const nextCardId = pendingAskBatch.remainingCardIds.find((cardId) => !myHand.includes(cardId));
    if (!nextCardId) {
      updatePendingAskBatch(null);
      setActionLoading(false);
      return;
    }

    const remainingCardIds = pendingAskBatch.remainingCardIds.filter((cardId) => cardId !== nextCardId);
    updatePendingAskBatch({
      targetPlayerId: pendingAskBatch.targetPlayerId,
      requestedCardIds: pendingAskBatch.requestedCardIds,
      remainingCardIds,
      awaitingResultFor: nextCardId,
      waitingForStateSync: false,
      lastKnownTargetCardCount: targetPlayer.cardCount,
    });
    handleAsk(pendingAskBatch.targetPlayerId, nextCardId, pendingAskBatch.requestedCardIds);
  }, [gameState?.currentTurnPlayerId, handleAsk, myHand, myPlayerId, pendingAskBatch, players, updatePendingAskBatch]);

  const handleGoHome = useCallback(() => router.push('/'), [router]);

  if (stopCode === 4016 || (stopCode === 4015 && needs === 'refused')) return <GameErrorView roomCode={roomCode} testId="safety-stop-view" emoji="🃏" title={stopCode === 4015 ? t('safety.refused') : isSuspensionOver ? t('safety.suspended.over') : t('safety.suspended.title')} body={null} onPrimary={handleGoHome} />;
  if (reconnectStatus === 'session_expired') return <GameErrorView roomCode={roomCode} testId="session-expired-view" emoji="🔒" title={t('game.page.sessionExpired')} body={t('game.messages.signInAgainToReturnToYourSeat')} onPrimary={handleGoHome} />;
  if (invalidFormat) return <GameErrorView roomCode={roomCode} testId="invalid-format-view" emoji="🃏" title={t('game.page.invalidRoomCode')} body={<><Translate i18nKey="game.page.invalidCodeMessage" values={{ code: roomCode }} components={{ code: <span className="font-mono text-red-400" /> }} /></>} onPrimary={handleGoHome} />;
  if ((loading || awaitingAdmission) && serverUnreachable) return <GameErrorView roomCode={roomCode} testId="server-unreachable-view" emoji="📡" title={t('game.page.canTReachTheServer')} body={t('game.messages.stillTryingTheGameOpensAsSoonAs')} onPrimary={handleGoHome} />;
  if (loading) return <LoadingView wakingUp={roomRetrying} />;
  if (notFound) return <GameErrorView roomCode={roomCode} testId="not-found-view" emoji="🔍" title={t('game.page.roomNotFound')} body={<><Translate i18nKey="game.page.notFoundMessage" values={{ code: roomCode }} components={{ code: <span className="font-mono text-emerald-400" /> }} /></>} onPrimary={handleGoHome} />;
  if (!room) return <GameErrorView roomCode={roomCode} testId="generic-error-view" emoji="⚠️" title={t('game.page.somethingWentWrong')} body={t('game.messages.couldNotLoadTheGame')} onPrimary={handleGoHome} />;
  if (room.status === 'in_progress' && (reconnectStatus === 'no_session' || (wsStatus === 'error' && stopCode === 4003 && !myPlayerId))) {
    return <GameErrorView roomCode={roomCode} testId="game-already-started" emoji="🃏" title={t('lobby.gameAlreadyStarted')} body={t('lobby.seatsClosedAfterStart')} onPrimary={handleGoHome} />;
  }
  if (room.status === 'cancelled') return <GameErrorView roomCode={roomCode} testId="cancelled-view" emoji="🚫" title={t('game.page.gameCancelled')} body={<><Translate i18nKey="game.page.cancelledMessage" values={{ code: room.code }} components={{ code: <span className="font-mono text-slate-300" /> }} /></>} onPrimary={handleGoHome} />;
  if (room.status === 'abandoned' || roomDissolved?.reason === 'all_bots') {
    return (
      <GameErrorView
        roomCode={roomCode}
        testId="abandoned-view"
        emoji="🤖"
        title={t('game.page.gameAbandoned')}
        body={<><Translate i18nKey="game.page.abandonedMessage" values={{ code: room.code }} components={{ code: <span className="font-mono text-slate-300" /> }} /></>}
        onPrimary={handleGoHome}
      />
    );
  }

  const finalGameOver =
    gameOver ??
    (gameState?.status === 'completed'
      ? {
          type: 'game_over' as const,
          winner: gameState.winner ?? null,
          tiebreakerWinner: gameState.tiebreakerWinner ?? null,
          scores: gameState.scores,
        }
      : gameSummary
        ? {
            type: 'game_over' as const,
            winner: gameSummary.winner ?? null,
            tiebreakerWinner: gameSummary.tiebreakerWinner ?? null,
            scores: gameSummary.scores,
          }
        : null);

  const finalDeclaredSuits =
    gameState?.declaredSuits && gameState.declaredSuits.length > 0
      ? gameState.declaredSuits
      : (gameSummary?.declaredSuits ?? []);

  // Only a seated player has controls that a stopped socket disables.
  const wsErrorBanner = (wsStatus === 'error' || rematchVote?.majorityReached) && wsError && myPlayerId ? (
    <div
      className="relative z-10 flex items-center justify-center gap-2 px-4 py-1.5 bg-rose-900/60 border-b border-rose-700/40 text-xs text-rose-200"
      role="alert"
      data-testid="ws-error-banner"
    >
      <span aria-hidden="true">⚠️</span>
      <span>{wsError}</span>
    </div>
  ) : null;

  const gameFinished = Boolean(finalGameOver || room.status === 'completed');
  if (gameFinished && !openReveal) {
    // Show a brief "Rematch starting…" overlay while redirect is in flight
    if (rematchStarted) {
      return (
        <div className="flex min-h-screen flex-col items-center justify-center bg-gradient-to-b from-emerald-950 via-slate-900 to-slate-950 px-4 gap-4" role="status" data-testid="rematch-starting-view">
          <CardFan />
          <p className="text-xl font-bold text-white">{t('game.page.rematchStarting')}</p>
          <p className="text-sm text-slate-400">{t('game.page.startingTheNewGame')}</p>
        </div>
      );
    }

    const resultActions = (
      <div className="flex w-full max-w-sm flex-col items-center gap-2">
        {roomDissolved ? (
          <div
            className="flex flex-col items-center gap-3 px-4 py-4 rounded-2xl border border-slate-700/60 bg-slate-800/70 backdrop-blur-sm w-full max-w-sm text-center"
            data-testid="room-dissolved-notice"
            role="status"
            aria-label={t('game.page.roomDissolved')}
          >
            <span className="text-3xl" aria-hidden="true">🏚️</span>
            <p className="text-sm font-semibold text-slate-200">{t('game.page.roomDissolved')}</p>
            <p className="text-xs text-slate-400">
              {roomDissolved.reason === 'timeout'
                ? t('game.labels.theRematchVoteTimedOutAndTheRoomHasBeenClosed')
                : roomDissolved.reason === 'majority_no'
                ? t('game.labels.theMajorityVotedNoAndTheRoomHasBeenClosed')
                : t('game.labels.allHumanPlayersLeftSoTheBotOnlyGameWasEndedAutomatically')}
            </p>
          </div>
        ) : (
          /* Rematch voting panel — only shown to actual players */
          myPlayerId && (rematchVote || rematchDeclined) && (
            <RematchVotePanel
              rematchVote={shownVote}
              rematchDeclined={rematchDeclined}
              myPlayerId={myPlayerId}
              onVote={vote => _afterGuestCheck(() => sendRematchVote(vote))}
              onStart={roundId => _afterGuestCheck(() => sendRematchInitiate(roundId))}
              voteStartedAt={voteStartedAt}
              disabled={!canSend}
            />
          )
        )}

        {myPlayerId && <RewardResults
          token={reconnectBearerToken}
          guest={!!isGuest}
          rewardReceipt={rewardReceipt}
          rematchRoundId={rematchVote?.roundId}
          rewardRevision={gameOver?.rewardRevision}
        />}
        {myPlayerId && (
          <button type="button" aria-haspopup="dialog" onClick={() => setPlayersOpen(true)}
            className="min-h-11 rounded-xl border border-slate-600 bg-slate-800 px-5 py-2 text-sm font-semibold text-slate-100 hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-emerald-300">
            {t('safety.players.title')}
          </button>
        )}
        <BackToHomeButton onClick={handleGoHome} />
      </div>
    );

    return (
      <div
        className="flex min-h-screen flex-col items-center justify-center bg-gradient-to-b from-emerald-950 via-slate-900 to-slate-950 px-4 py-8 gap-6 overflow-y-auto"
        data-testid="game-completed-view"
      >
        {wsStatus === 'reconnecting' && (
          <div className="fixed inset-x-0 top-0 z-50">
            <ReconnectBar onRetry={retryNow} />
          </div>
        )}
        {wsErrorBanner && <div className="fixed inset-x-0 top-0 z-50">{wsErrorBanner}</div>}
        {playersOpen && <PlayersDialog players={players} myPlayerId={myPlayerId} roomCode={room.code} onClose={() => setPlayersOpen(false)} />}

        {finalGameOver ? (
          <GameOverScreen
            winner={finalGameOver.winner ?? null}
            tiebreakerWinner={finalGameOver.tiebreakerWinner ?? null}
            scores={finalGameOver.scores}
            declaredSuits={finalDeclaredSuits}
            myTeamId={myTeamId}
            myPlayerId={myPlayerId}
            players={players}
            matchDurationMs={gameState?.matchDurationMs ?? gameSummary?.matchDurationMs}
            playerSummaries={gameSummary?.playerSummaries}
            mvpPlayerId={gameSummary?.mvpPlayerId ?? null}
            variant={t(VARIANT_LABEL_KEYS[room.card_removal_variant])}
            roomCode={room.code}
          >
            {resultActions}
          </GameOverScreen>
        ) : (
          <>
            <h1 className="text-2xl font-bold text-white">{t('game.page.gameOver')}</h1>
            <p role="status" className="flex items-center gap-2 text-slate-300"><CardFan compact />{t('game.page.waitingForTheFinalScore')}</p>
            {resultActions}
          </>
        )}
      </div>
    );
  }

  if (!canShowCards) return <LoadingView label={t('game.messages.loadingCardArt')} />;
  const effectiveVariant = resolvedVariant;
  const effectivePlayerCount = playerCount ?? room.player_count;
  const hasVoiceSeat = Boolean(
    ageGroup === 'adult' && gameState?.voiceEnabled === true && gameState.status === 'active' && room.code === roomCode &&
    myPlayer && !myPlayer.isBot && hasEnoughVoicePlayers(players),
  );
  const guestVoiceSeat = hasVoiceSeat && (isGuest || Boolean(myPlayer?.isGuest));
  const canJoinVoice = hasVoiceSeat && !guestVoiceSeat && myPlayer?.isGuest === false && sessionId === myPlayerId;

  return (
    <GameProvider value={{
      wsStatus, myPlayerId, myHand, players, gameState, variant, playerCount,
      lastAskResult, lastDeclareResult, turnTimer, botTakeover, rematchVote, rematchDeclined,
      sendAsk, sendDeclare, sendRematchVote,
      eligibleNextTurnPlayerIds,
      error: wsError,
    }}>
    <VoiceProvider
      roomCode={room.code}
      bearerToken={gameBearerToken}
      isGuest={isGuest}
      canJoin={canJoinVoice}
    >
    <div className="flex h-[100dvh] flex-col bg-gradient-to-b from-emerald-950 via-slate-900 to-slate-950 overflow-hidden" data-testid="game-view">
      <div className="pointer-events-none fixed inset-0 overflow-hidden opacity-5 select-none" aria-hidden="true">
        <span className="absolute text-[20rem] -top-16 -right-16 text-white">♦</span>
        <span className="absolute text-[14rem] bottom-0 -left-8 text-white">♣</span>
      </div>

      <GameHeader
        gameState={gameState}
        myTeamId={myTeamId}
        wsStatus={wsStatus}
        onGoHome={handleGoHome}
        onBotSpeed={sendBotSpeed}
        onAbandon={sendAbandonGame}
        onOpenPlayers={() => setPlayersOpen(true)}
        abandonPending={abandonPending}
        error={wsError}
        hostName={gameState?.hostPlayerId ? getPlayerDisplayName(gameState.hostPlayerId) : undefined}
        guestVoiceSeat={guestVoiceSeat}
        voiceToken={gameBearerToken}
      />

      {!muted && audioBlocked && (
        <button type="button" onClick={unlockGameAudio}
          className="relative self-center rounded-full bg-slate-800 px-4 py-1.5 text-sm font-medium text-emerald-200">
          {t('sound.enable')}
        </button>
      )}
      {canJoinVoice && <VoiceAudioLayer />}
      {playersOpen && <PlayersDialog players={players} myPlayerId={myPlayerId} roomCode={room.code} canMute={canJoinVoice} reconnecting={reconnectWindows} onClose={() => setPlayersOpen(false)} />}
      {myPlayerId && <TableVoiceControl bubble={speechBubble} muted={muted} isBatch={tableAsk?.isBatch} roomCode={room.code}
        players={players}
        botDelayMs={gameState?.botDelayMs} move={nextAskAnimation ?? lastVisibleAskResult} latestAskId={lastAskResult?.voiceEventId}
        declarationActive={!!lastDeclareResult && !lastAskResult} currentTurnId={gameState?.currentTurnPlayerId} getDisplayName={getPlayerDisplayName}
        onReply={playReply} />}

      {/*
       * Bot-takeover banner
       *
       * Shown to ALL clients (including the timed-out player) when the server
       * broadcasts `bot_takeover` — indicating the human player's 30-second turn
       * timer expired and the bot is now executing their move automatically.
       *
       * Cleared automatically when the following `ask_result` or
       * `declaration_result` arrives (handled in useGameSocket).
       */}
      {wsErrorBanner}

      {wsStatus === 'reconnecting' && <ReconnectBar onRetry={retryNow} />}

      {reclaimQueued && (
        <div
          className="relative z-10 flex items-center justify-center gap-2 px-4 py-1.5 bg-sky-900/60 border-b border-sky-700/40 text-xs text-sky-200"
          role="status"
          aria-live="polite"
          data-testid="reclaim-queued-banner"
        >
          <span aria-hidden="true">⏳</span>
          <span>{t('game.page.reclaimQueued')}</span>
        </div>
      )}

      {botTakeover && (
        <div
          className="relative z-10 flex items-center justify-center gap-2 px-4 py-1.5 bg-orange-900/60 border-b border-orange-700/40 text-xs text-orange-200 animate-pulse"
          role="status"
          aria-live="polite"
          data-testid="bot-takeover-banner"
        >
          <span aria-hidden="true">🤖</span>
          <span>
            {botTakeover.playerId === myPlayerId
              ? t('game.labels.yourTurnTimedOutBotIsPlayingYourMove')
              : t('game.botTakeover', { name: players.find((p) => p.playerId === botTakeover.playerId)?.displayName ?? t('game.labels.player') })}
          </span>
        </div>
      )}

      <LastMoveDisplay message={currentLastMoveMessage} players={players} concealed={!!openReveal} />

      {declareProgress && declareProgress.declarerId !== myPlayerId && (
        <div className="relative z-10 px-4 py-2 border-b border-amber-800/40">
          <DeclarationProgressBanner
            progress={declareProgress}
            players={players}
            data-testid="declaration-progress-banner-strip"
          />
        </div>
      )}

      {/* Render function that wraps teammate seats with DeclareDropSeat during inline declare */}
      {(() => {
        const declareSeatWrapper = declareMode && declareSelectedSuit
          ? (player: import('@/types/game').GamePlayer, seatElement: React.ReactNode) => (
              <DeclareDropSeat
                playerId={player.playerId}
                isOpponent={player.teamId !== myTeamId}
                name={player.displayName}
                assignedCards={declareSuitCards.filter(card => declareAssignment[card] === player.playerId)}
                onRemoveCard={handleDeclareRemoveCard}
                disabled={!canSend || actionLoading || !declareTeammateIds.includes(player.playerId)}
                hasSelectedCard={!!declareSelectedCard}
                onTapZone={() => { if (declareSelectedCard) assignDeclareCard(declareSelectedCard, player.playerId); }}
                isMe={player.playerId === myPlayerId}
              >
                {seatElement}
              </DeclareDropSeat>
            )
          : undefined;

        const mainContent = (
          <>
          <main className="relative z-10 flex min-h-0 flex-1 items-stretch justify-center overflow-hidden px-2 py-2 sm:px-3 sm:py-3 lg:px-5 xl:px-6">
            <div className="game-table-space h-full w-full">
              {openReveal && (
                <DeclarationCardReveal key={`result-${openReveal.halfSuitId}`} reveal={openReveal} players={players} variant={effectiveVariant} viewerId={myPlayerId}
                  onClose={() => { revealTappedAt.current = performance.now(); closeReveal(); }} />
              )}
              <CircularGameTable
                storyPortraits
                tableAsk={tableAsk}
                presentingAskerId={presentingAskerId}
                pendingAskTargetId={nextAskAnimation?.targetId}
                players={players}
                myPlayerId={myPlayerId}
                playerCount={effectivePlayerCount as 6 | 8}
                currentTurnPlayerId={gameState?.currentTurnPlayerId ?? null}
                indicatorActive={indicatorActive || (isMyTurn && !actionLoading && lastAskResult?.newTurnPlayerId === myPlayerId)}
                highlightedPlayerIds={highlightedPlayerIds}
                onSeatClick={seatClickHandler}
                askTargetPlayerIds={selectedAskCardIds.length > 0 ? validAskTargetIds : undefined}
                onAskTargetClick={selectedAskCardIds.length > 0 ? handleAskTargetSeat : undefined}
                onOpeningDealComplete={isDealAnimating ? finishOpeningDeal : undefined}
                renderSeatWrapper={declareSeatWrapper}
              >
                <DeclaredBooksTable
                  declaredSuits={declaredSuits}
                  playerCount={effectivePlayerCount === 8 ? 8 : 6}
                  arrivingId={declarationReveal?.halfSuitId}
                />
              </CircularGameTable>
              <TableCardTransfer denial={askDeniedCue} flight={cardFlight} onComplete={clearAskAnimation} />
              {declarationReveal && <WonSetGather key={`cards-${declarationReveal.halfSuitId}`} reveal={declarationReveal} variant={effectiveVariant} />}
            </div>
          </main>
          </>
        );

        let handPrompt: React.ReactNode = t('game.labels.pickAHalfSuit');
        if (!isMyTurn) {
          const currentPlayer = players.find((player) => player.playerId === (presentingAskerId ?? gameState?.currentTurnPlayerId));
          handPrompt = currentPlayer ? t('game.playerTurn', { name: currentPlayer.displayName }) : t('game.labels.waitingForTheNextTurn');
        } else if (declareMode) {
          handPrompt = t('game.labels.pickAHalfSuitToDeclare');
        } else if (!validAskTargetIds.size) {
          handPrompt = t('asks.AskCardModal.noOpponentsWithCardsAvailableToAsk');
        } else if (selectedAskCardIds.length) {
          handPrompt = selectedAskCardIds.length === 1
            ? t('asks.tapOpponentForCard', { card: cardLabel(selectedAskCardIds[0]) })
            : t('asks.tapOpponentForCount', { count: selectedAskCardIds.length });
        } else if (showAskInline && selectedAskHalfSuit) {
          handPrompt = (
            <><Translate i18nKey="asks.pickMissingCards" values={{ halfSuit: halfSuitLabel(selectedAskHalfSuit) }}
              components={{ halfSuit: <strong />, keyboard: <span className="keyboard-hint" /> }} /></>
          );
        }

        const askTraySuit = showAskInline && isMyTurn && !isTurnPassMode ? selectedAskHalfSuit : null;
        const hintSuit = showDeclareTray ? declareSelectedSuit : askTraySuit;
        const memoryHints = hintSuit && gameState && gameState.memoryHintsEnabled !== false && (
          <KnowledgePanel
            players={players} myPlayerId={myPlayerId} myHand={myHand} askHistory={askHistory}
            declaredSuits={declaredSuits.map(suit => suit.halfSuitId)} variant={effectiveVariant}
            key={hintSuit} selectedSuit={hintSuit}
          />
        );
        const handTimer = handoffPending ? null : postDeclarationTimer ?? (isSelectingNextTurn ? null : turnDeadline);
        const isMyTimer = postDeclarationTimer ? isMyTurn : turnDeadline?.playerId === myPlayerId;

        const footerContent = !gameFinished && (
          <>
          <footer className="relative z-20 border-t hand-tray px-3 py-2.5 lg:px-5 lg:py-3" data-testid="player-hand-area">
            {myPlayer ? (
              <div className="mx-auto flex w-full max-w-[82rem] flex-col gap-2 xl:max-w-[90rem] 2xl:max-w-[98rem]" data-testid="game-controls">
                {!showDeclareTray && <div className="hand-status">
                  {isSelectingNextTurn ? (
                    <DeclarationTurnPassPrompt
                      isMyTurn={isMyTurn}
                      canGoAgain={!!highlightedPlayerIds?.has(myPlayer.playerId)}
                      chooserName={currentTurnPlayer?.displayName ?? null}
                      pending={pendingTurnPassAck}
                      goingAgain={chosenNextId === myPlayer.playerId}
                    />
                  ) : (
                    <span className="text-sm font-medium text-slate-200" role="status" data-testid={
                      !isMyTurn ? 'waiting-prompt' : declareMode ? 'declare-card-prompt' : selectedAskCardIds.length ? 'ask-seat-prompt' : 'ask-prompt'
                    }>
                      {handPrompt}
                    </span>
                  )}
                  {memoryHints}
                  {handTimer && gameState && (
                    <CountdownTimer
                      className="tray-timer"
                      key={handTimer.expiresAt}
                      expiresAt={handTimer.expiresAt}
                      durationMs={handTimer.durationMs}
                      isMyTimer={isMyTimer}
                      label={postDeclarationTimer ? t('game.labels.chooseNextTurn') : isMyTimer ? t('game.labels.yourTurn') : t('game.labels.turnTimer')}
                    />
                  )}
                  {isMyTurn && !isTurnPassMode && !showAskInline && (
                    <div className="flex items-center gap-2">
                      <ActionModeToggle
                        declareMode={declareMode}
                        disabled={actionLoading || !canSend}
                        onChange={(declare) => {
                          if (declare) {
                            resetAskMode();
                            setDeclareMode(true);
                          } else {
                            resetDeclareMode();
                          }
                        }}
                      />
                    </div>
                  )}
                </div>}
                {askTraySuit && (
                  <div ref={askTrayRef}>
                    <InlineAskTray
                      myHand={myHand}
                      variant={effectiveVariant}
                      halfSuitId={askTraySuit}
                      selectedCardIds={selectedAskCardIds}
                      onToggleCard={handleAskCardToggle}
                      isLoading={actionLoading}
                    />
                  </div>
                )}
                {showDeclareTray && (
                  <InlineDeclareTray
                    halfSuitId={declareSelectedSuit!}
                    cards={declareSuitCards}
                    assignment={declareAssignment}
                    players={players}
                    myPlayerId={myPlayer.playerId}
                    hints={memoryHints}
                    selectedCard={declareSelectedCard}
                    onTapCard={handleDeclareTapCard}
                    timer={turnDeadline?.playerId === myPlayerId ? turnDeadline : null}
                    isLoading={actionLoading}
                    disabled={!canSend}
                    onConfirm={handleDeclareConfirm}
                    onCancel={cancelDeclare}
                  />
                )}
                <div className={[
                  'transition-opacity',
                  showAskInline || showDeclareTray ? 'hidden' : 'opacity-100',
                  declareMode && !declareSelectedSuit ? 'ring-2 ring-violet-500/70 rounded-xl shadow-lg shadow-violet-500/20' : '',
                ].join(' ')}>
                  <HalfSuitHand
                    hand={myHand}
                    available={declareMode ? undefined : availableAskHalfSuits}
                    onSelect={isMyTurn && canSend && !actionLoading && !isTurnPassMode && !showAskInline && !declareSelectedSuit
                      ? (declareMode ? handleDeclareHalfSuitSelect : handleAskHalfSuitSelect)
                      : undefined}
                    variant={effectiveVariant}
                    newlyArrivedCardId={newlyArrivedCardId}
                  />
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-center gap-2 text-xs text-slate-500 py-2" data-testid="seat-status">
                {(wsStatus === 'reconnecting' || wsStatus === 'connecting' || (wsStatus === 'connected' && !players.length)) && <CardFan compact />}
                {wsStatus === 'reconnecting'
                  ? t('game.labels.reconnecting')
                  : (wsStatus === 'connected' || wsStatus === 'connecting')
                  ? t('game.labels.connectingToGame')
                  : wsStatus === 'error'
                  ? wsError ? t('game.connectionRetryWithError', { error: wsError }) : t('game.connectionRetry')
                  : t('game.labels.notConnectedToGameServer')}
              </div>
            )}
          </footer>
          </>
        );

        if (declareMode && declareSelectedSuit) {
          return (
            <DeclarationDndContext
              sensors={declareSensors}
              collisionDetection={declarationSeatCollision}
              autoScroll={false}
              onDragStart={() => setDeclareSelectedCard(null)}
              onDragEnd={handleDeclareDragEnd}
            >
              {mainContent}
              {footerContent}
              <DeclareDragOverlay />
            </DeclarationDndContext>
          );
        }

        return <>{mainContent}{footerContent}</>;
      })()}
      {room.status === 'starting' && !gameState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm" role="status" data-testid="starting-overlay">
          <div className="flex flex-col items-center gap-4 text-white">
            <CardFan />
            <p className="text-lg font-semibold">{t('game.page.gameStarting')}</p>
          </div>
        </div>
      )}

    </div>
    </VoiceProvider>
    </GameProvider>
  );
}

function LoadingView({ wakingUp = false, label = t('game.labels.loadingGame') }: { wakingUp?: boolean; label?: string }) {
  return (
    <div
      className="animate-delayed-reveal flex min-h-screen items-center justify-center bg-gradient-to-b from-emerald-950 via-slate-900 to-slate-950"
      data-testid="game-loading"
      role="status"
      aria-label={label}
    >
      <div className="flex flex-col items-center gap-5 text-slate-400">
        <CardFan />
        <span className="text-sm tracking-wide">{label}</span>
        {wakingUp && <span className="text-sm text-amber-200">{t('game.page.wakingUpTheTableThisCanTake')}</span>}
      </div>
    </div>
  );
}

function GameErrorView({ roomCode, emoji, title, body, onPrimary, testId }: { roomCode: string | null; emoji: string; title: string; body: React.ReactNode; onPrimary: () => void; testId?: string; }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-gradient-to-b from-emerald-950 via-slate-900 to-slate-950 px-4 gap-6" data-testid={testId}>
      <div className="text-center max-w-sm"><div className="text-5xl mb-4">{emoji}</div><h1 className="text-2xl font-bold text-white mb-3">{title}</h1><p className="text-slate-300 text-sm">{body}</p></div>
      <BackToHomeButton onClick={onPrimary} />
      <ReportProblem path={gamePath(roomCode ?? '')} roomCode={roomCode} />
    </div>
  );
}
