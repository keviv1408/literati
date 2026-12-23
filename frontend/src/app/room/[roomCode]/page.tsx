'use client';

/**
 * Room Lobby Page — /room/[roomCode]
 *
 * The host lands here immediately after creating a private room.
 * Invited friends join from the shared player link.
 * Two labelled team columns with player cards for each seat.
 * Seats alternate T1-T2-T1-T2; empty seats show "Waiting…".
 * Real-time WebSocket seat updates arrive in
 * Kicked-player handling —
 * • On mount checks localStorage to see if this browser was
 * previously kicked from this room; if so, shows the dismissal
 * notice immediately without even fetching room details.
 * • Connects to the backend WebSocket and listens for
 * "player-kicked" events targeting the current session.
 * • When kicked, persists the room code to localStorage and
 * renders the dismissal notice, blocking re-entry.
 * Auto-reconnect on page refresh —
 * • useReconnect validates the stored session (guest token or
 * Supabase JWT) against the backend before the WebSocket opens.
 * • Shows "Reconnecting…" spinner while session is being validated.
 * • Shows "Session Expired" notice for registered users whose
 * tokens are fully expired (sign-in redirect provided).
 * • Guest stale-token recovery is transparent: the hook creates a
 * fresh guest session silently when the old one is no longer
 * in the server's in-memory store.
 * • Shows a retryable "Connection Error" screen when the backend
 * is unreachable.
 *
 */

import { useVoiceBalance } from '@/hooks/useVoiceBalance';
import { isRetiredRoomLink } from '@/lib/roomJoinInput';
import { useLanguage } from '@/hooks/useLanguage';
import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { playerError } from '@/lib/playerError';
import { t } from '@/lib/i18n';
import LegalNote from '@/components/LegalNote';
import ReportProblem from '@/components/ReportProblem';
import CardFan from '@/components/CardFan';
import { useEffect, useState, useCallback, useRef, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import NotFoundPage from '@/components/NotFoundPage';
import BackToHomeButton from '@/components/BackToHomeButton';
import { abandonLobby, getRoomByCode, ApiError } from '@/lib/api';
import { createApiErrorReport } from '@/lib/apiErrorReport';
import { takeCreatedRoomSession, type CreatedRoomSession } from '@/lib/createdRoomSession';
import { backoffDelayMs, retryWithBackoff } from '@/lib/backoff';
import { gamePath, isAndroidBuild, roomPath } from '@/lib/appPaths';
import { trackEvent } from '@/lib/analytics';
import { trackLobbyGameStarted } from '@/lib/trackLobbyGameStarted';
import { isKickedFromRoom } from '@/lib/kickedRooms';
import {
  saveRoomMembership,
  loadRoomMembership,
  clearRoomMembership,
  type RoomRole,
} from '@/lib/roomMembership';
import { consumeCreatedRoom } from '@/components/CreateRoomModal';
import { useRoomSocket } from '@/hooks/useRoomSocket';
import { queueOpeningDeal } from '@/lib/openingDeal';
import { useCardDeck } from '@/hooks/useCardDeck';
import { useReconnect } from '@/hooks/useReconnect';
import { useLobbyRecovery } from '@/hooks/useLobbyRecovery';
import { useAccount } from '@/contexts/AccountContext';
import { useGuest } from '@/contexts/GuestContext';
import { useSafety, useSafetyStop } from '@/contexts/SafetyContext';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayName } from '@/types/user';
import AccountControls from '@/components/AccountControls';
import Avatar from '@/components/Avatar';
import type { Room, Team } from '@/types/room';
import { hasEnoughVoicePlayers, type BotDifficulty } from '@/types/game';
import BotDifficultySelect from '@/components/BotDifficultySelect';
import DraggableLobbyTeamColumns from '@/components/DraggableLobbyTeamColumns';
import { LobbyStartControl } from '@/components/LobbyStartControl';
import RewardCollection from '@/components/RewardCollection';
import AvatarPicker from '@/components/AvatarPicker';
import KickPlayerButton from '@/components/KickPlayerButton';
import LanguageControl from '@/components/LanguageControl';
import LobbyHeading from '@/components/LobbyHeading';
import LobbyInviteButton from '@/components/LobbyInviteButton';
import LobbyTutorial from '@/components/LobbyTutorial';
import LobbySetting from '@/components/LobbySetting';
import LobbyVoiceSignIn from '@/components/LobbyVoiceSignIn';
import LobbyGuestBanner from '@/components/LobbyGuestBanner';
import { buildEmptySeats } from '@/types/lobby';
import type { LobbyPlayer } from '@/types/lobby';

// ── Page component ───────────────────────────────────────────────────────────

interface PageProps {
  params: Promise<{ roomCode: string }>;
}

function _closedLobbyMessage(status: Room['status'] | undefined, stopCode: number | null) {
  if (status === 'abandoned' || stopCode === 4012) return { title: 'lobby.gameEndedEarly', body: 'lobby.gameInviteClosed' };
  if (status === 'completed' || stopCode === 4011) return { title: 'lobby.gameFinished', body: 'lobby.gameInviteClosed' };
  if (status === 'cancelled' || stopCode === 4005) return { title: 'lobby.lobbyClosed', body: 'lobby.thisLobbyIsClosedForEveryone' };
  return null;
}

export default function RoomLobbyPage({ params }: PageProps) {
  const retired = isRetiredRoomLink(useSearchParams());
  const [entry, setEntry] = useState<{ roomCode: string; hostSession: CreatedRoomSession | null } | null>(null);
  useEffect(() => {
    if (retired) return;
    let current = true;
    params.then(({ roomCode: code }) => {
      if (!current) return;
      const roomCode = code.toUpperCase();
      setEntry({ roomCode, hostSession: takeCreatedRoomSession(roomCode) });
    });
    return () => { current = false; };
  }, [params, retired]);
  if (retired) return <NotFoundPage />;
  return entry && <PlayerLobby key={entry.roomCode} {...entry} />;
}

function PlayerLobby({ roomCode, hostSession }: { roomCode: string; hostSession: CreatedRoomSession | null }) {
  useLanguage();
  useCardDeck();
  const router = useRouter();
  const [previousSeat] = useState(() => loadRoomMembership(roomCode)?.playerId);

  const {
    status: reconnectStatus,
    sessionId: reconnectSessionId,
    bearerToken: baseToken,
    errorMessage: reconnectError,
    refusal,
    retry: retryReconnect,
  } = useReconnect(hostSession, !hostSession && !previousSeat);
  const { needs, ageGroup, loading: safetyLoading, requireReady, restrictionOn, explainVoiceOff } = useSafety();
  const isAdult = ageGroup === 'adult';
  const voiceOff = isAdult && restrictionOn('voice');
  const rulesFirst = needs === 'rules' || needs === 'refused';

  const { session: account } = useAccount();
  const { setGuestName, requireGuestName } = useGuest();
  const abandonDialog = useRef<HTMLDialogElement>(null);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useLocalizedMessage();
  const [joinName, setJoinName] = useState('');
  const [joinAttempted, setJoinAttempted] = useState(false);
  const sharedInvite = useSearchParams().get('invite') === '1';
  const inviteCounted = useRef(false);
  const joinError = joinAttempted ? validateDisplayName(joinName) : null;

  const [room, setRoom] = useState<Room | null>(null);
  // The server gives the host's own name only to a caller it knows.
  const [knowsHost, setKnowsHost] = useState(false);
  const [inviteLink, setInviteLink] = useState<string>();
  const [lookup, setLookup] = useState<'loading' | 'retrying' | 'ready' | 'missing' | 'error'>('loading');
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const invalidCode = !/^[A-Z0-9]{6}$/.test(roomCode);

  /**
   * Lobby seats derived from the live WebSocket player list.
   *
   * The room WS server (/ws/room/<CODE>) broadcasts a full `room_players`
   * snapshot after every state change (join, leave, kick, team switch).
   * Each player has a `teamId` (1 or 2). We map T1 players to even seat
   * indices and T2 players to odd seat indices, preserving server-side order
   * within each team so the layout is deterministic for all clients.
   */
  const [seats, setSeats] = useState<Array<LobbyPlayer | null>>([]);

  // ── Kicked-player state ────────────────────────────────────────
  /**
   * True when localStorage already marks this browser as kicked from this
   * room — checked synchronously on mount so the notice shows before any
   * network fetch.
   */
  const [kickedOnEntry] = useState(() => isKickedFromRoom(roomCode));
  const bearerToken = reconnectStatus === 'ready' && !kickedOnEntry ? baseToken : null;
  const sessionId = reconnectStatus === 'ready' ? reconnectSessionId : null;

  const handleKickedLive = useCallback(() => {
    clearRoomMembership(roomCode);
  }, [roomCode]);

  const {
    wsStatus,
    isKicked,
    kickReason,
    emit: socketEmit,
    players: wsPlayers,
    reconnectingPlayers,
    myPlayerId,
    kickPlayer,
    makeHost,
    changeTeam,
    setAvatar,
    memoryHintsEnabled,
    hintsSaving,
    changeMemoryHints,
    voiceEnabled,
    voiceSaving,
    changeVoiceEnabled,
    startGame,
    rematchBotDifficulty,
    changeRematchBotDifficulty,
    lobbyStarting,
    lastError: wsError,
    lastErrorCode,
    errorSeq,
    stopCode,
    hostChangedEvent,
    checkingAccount,
  } = useRoomSocket({
    roomCode: !kickedOnEntry && !safetyLoading && !rulesFirst && lookup === 'ready' && (room?.status === 'waiting' || room?.status === 'starting') ? roomCode : null,
    sessionId,
    bearerToken,
    onKicked: handleKickedLive,
  });

  const { recovering } = useLobbyRecovery({
    roomCode: kickedOnEntry ? null : roomCode,
    wsStatus,
    stopCode,
    retry: retryReconnect,
  });
  const isSuspensionOver = useSafetyStop(stopCode, baseToken, retryReconnect);

  // Derive whether the current user is the host by finding their entry in the
  // live WebSocket player list returned by the server. The `isHost` flag is the
  // server's live lobby flag (seeded from either host column, moved by a host
  // transfer), so no client-side spoofing is possible.
  const myWsPlayer = wsPlayers.find((p) => p.playerId === myPlayerId);
  const [avatarReplay, setAvatarReplay] = useState(0);
  function _selectAvatar(id: string) {
    if (id === myWsPlayer?.avatarId) setAvatarReplay(count => count + 1);
    setAvatar(id);
  }
  const amIHostLive = myWsPlayer?.isHost ?? false;
  // Admission can succeed after the opening claim seen by the initial HTTP lookup expires.
  const lobbyWaiting = room?.status === 'waiting' || (room?.status === 'starting' && !!myWsPlayer);
  useEffect(() => {
    if (!sharedInvite || inviteCounted.current || !room || !myWsPlayer || myWsPlayer.isHost ||
        myWsPlayer.playerId === previousSeat || isKicked || kickedOnEntry || wsStatus !== 'connected') return;
    inviteCounted.current = true;
    trackEvent('invite_joined', { player_count: room.player_count });
  }, [sharedInvite, myWsPlayer, previousSeat, room, isKicked, kickedOnEntry, wsStatus]);

  const hasVoicePlayers = hasEnoughVoicePlayers(wsPlayers);
  const canUseLobbyVoice = isAdult && lobbyWaiting && wsStatus === 'connected' && voiceEnabled &&
    hasVoicePlayers && myWsPlayer?.isGuest === false && !myWsPlayer.isBot && !isKicked;
  const { balance: myVoiceBalance } = useVoiceBalance(canUseLobbyVoice ? bearerToken : null);
  let voiceHelp = t('voice.lobbyHelp');
  if (myVoiceBalance?.poolStatus === 'exhausted') voiceHelp = t('voice.poolExhausted');
  else if (myVoiceBalance?.remainingSeconds === 0) voiceHelp = t('voice.lobbyOutOfMinutes');
  else if (myVoiceBalance?.poolStatus === 'reserved') voiceHelp = t('voice.allowanceExhausted');

  // ── Host-transfer notification ─────────────────────────────────────────────
  // When the server broadcasts `host_changed`, display a dismissable banner
  // so all lobby participants know who the new host is.
  const [hostChangedBanner, setHostChangedBanner] = useState<string | null>(null);

  useEffect(() => {
    if (!hostChangedEvent) return;
    const isMe = hostChangedEvent.newHostId === myPlayerId;
    const msg = isMe
      ? t('lobby.youAreNowTheHost')
      : t('lobby.newHost', { name: hostChangedEvent.newHostName });
    setHostChangedBanner(msg);
    // Auto-dismiss after 5 seconds.
    const timer = setTimeout(() => setHostChangedBanner(null), 5000);
    return () => clearTimeout(timer);
  }, [hostChangedEvent, myPlayerId]);

  /**
   * True from the moment the host clicks "Start Game" until the server
   * broadcasts 'lobby-starting' (or an error arrives). Used to show a
   * spinner on the button and prevent double-submission.
   */
  const [isStarting, setIsStarting] = useState(false);
  const [selectedDifficulty, setSelectedDifficulty] = useState<BotDifficulty>();
  const botDifficulty = rematchBotDifficulty ?? selectedDifficulty ?? 'medium';
  function _selectBotDifficulty(mode: BotDifficulty) {
    if (rematchBotDifficulty !== undefined) changeRematchBotDifficulty(mode);
    else setSelectedDifficulty(mode);
  }
  const [botStartRoom, setBotStartRoom] = useState<string | null>(null);
  const [startedFromHome, setStartedFromHome] = useState(false);
  const countedStart = useRef(false);

  const _startLobbyGame = useCallback((fromHome = false) => {
    if (!room || !startGame(rematchBotDifficulty === undefined ? botDifficulty : undefined)) return;
    setStartedFromHome(fromHome);
    setIsStarting(true);
  }, [room, startGame, rematchBotDifficulty, botDifficulty]);

  useEffect(() => {
    if (!room || botStartRoom !== room.code || !myWsPlayer || wsStatus !== 'connected') return;
    setBotStartRoom(null);
    if (amIHostLive && wsPlayers.length === 1 && lobbyWaiting && !lobbyStarting) _startLobbyGame(true);
  }, [room, botStartRoom, myWsPlayer, wsStatus, lobbyWaiting, amIHostLive, wsPlayers.length, lobbyStarting, _startLobbyGame]);

  // Reset isStarting on every server error frame (e.g. start_game rejected),
  // including a repeat of the same message.
  useEffect(() => {
    if (errorSeq > 0) setIsStarting(false);
  }, [errorSeq]);

  // A start request lost with the socket gets no error back, so the host must be able to press Start again.
  useEffect(() => {
    if (wsStatus !== 'connected') setIsStarting(false);
  }, [wsStatus]);

  useEffect(() => {
    if (!lobbyStarting || !amIHostLive || countedStart.current) return;
    countedStart.current = true;
    trackLobbyGameStarted(wsPlayers, startedFromHome);
  }, [lobbyStarting, amIHostLive, wsPlayers, startedFromHome]);

  const navigatingToGame = useRef(false);
  const enterGame = useCallback((startedRoom?: Room) => {
    if (navigatingToGame.current) return;
    navigatingToGame.current = true;
    if (startedRoom) queueOpeningDeal(startedRoom);
    // Back should return to the page before this lobby, which now redirects to the game.
    router.replace(gamePath(roomCode));
  }, [roomCode, router]);

  useEffect(() => {
    if (lobbyStarting && room) enterGame(room);
  }, [lobbyStarting, room, enterGame]);

  useEffect(() => {
    if (!roomCode || !bearerToken || !myWsPlayer || wsStatus !== 'connected') return;
    if (isKicked || kickedOnEntry) return;  // Don't save after being kicked.

    const role: RoomRole = amIHostLive ? 'host' : 'player';
    saveRoomMembership(roomCode, myWsPlayer.playerId, role);
  }, [roomCode, bearerToken, myWsPlayer, wsStatus, amIHostLive, isKicked, kickedOnEntry]);

  // ── Convert live wsPlayers to the seats array used by the team UI ─────────
  // Runs whenever the server broadcasts a room_players snapshot, keeping the
  // displayed seat columns in sync with the authoritative server state.
  useEffect(() => {
    // The table draws the bots of a game started from home. Their pictures here would hold it up on a slow line.
    if (!room || (startedFromHome && lobbyStarting)) return;

    if (wsPlayers.length === 0) {
      // No live data yet — show empty seats so the UI renders "Waiting…"
      setSeats(buildEmptySeats(room.player_count));
      return;
    }

    const newSeats = buildEmptySeats(room.player_count);

    // Team 1 sits on the even seats, team 2 on the odd ones. A held seat stays taken in its team.
    for (const team of [1, 2]) {
      [...wsPlayers, ...reconnectingPlayers].filter((p) => p.teamId === team).forEach((p, i) => {
        const idx = i * 2 + team - 1;
        if (idx >= room.player_count) return;
        newSeats[idx] = {
          seatIndex: idx,
          playerId: p.playerId,
          displayName: p.displayName,
          // read isBot from the server snapshot so bot seats
          // correctly render BotBadge indicators (e.g. after lobby-starting).
          isBot: p.isBot ?? false,
          isHost: p.isHost,
          isCurrentUser: p.playerId === myPlayerId,
          avatarId: p.avatarId ?? null,
          isReconnecting: p.isReconnecting,
        };
      });
    }

    setSeats(newSeats);
  }, [wsPlayers, reconnectingPlayers, room, myPlayerId, startedFromHome, lobbyStarting]);

  const createdRoom = useRef<ReturnType<typeof consumeCreatedRoom> | undefined>(undefined);
  useEffect(() => {
    if (invalidCode || kickedOnEntry || isKicked) return;

    // Keep the host's lobby available while Android fetches the public link.
    if (createdRoom.current === undefined) createdRoom.current = consumeCreatedRoom(roomCode);
    const cached = createdRoom.current;
    if (cached) {
      setBotStartRoom(cached.startWithBots ? cached.code : null);
      if (cached.startWithBots) setSelectedDifficulty(cached.botDifficulty);
      setRoom(cached);
      setInviteLink(undefined);
      setSeats(buildEmptySeats(cached.player_count));
      setLookup('ready');
      if (!isAndroidBuild()) return;
    }

    const errors = createApiErrorReport();
    return retryWithBackoff(async signal => {
      try {
        const { room: fetched, inviteLink, viewerKnown } = await getRoomByCode(roomCode, signal, errors.record, { asCaller: true });
        if (signal.aborted || navigatingToGame.current) return true;
        // The results page of a finished game also holds the rematch vote.
        if (fetched.status === 'in_progress' || (fetched.status === 'completed' && previousSeat)) {
          enterGame();
          return true;
        }
        setRoom(fetched);
        setKnowsHost(!!viewerKnown);
        setInviteLink(inviteLink);
        setLookup('ready');
        return true;
      } catch (err) {
        if (signal.aborted || navigatingToGame.current) return true;
        if (err instanceof ApiError && err.status === 404) {
          setLookup('missing');
          return true;
        }
        return false;
      }
    }, {
      attemptTimeoutMs: 15_000,
      maxAttempts: 4,
      onRetry: () => { if (!cached) setLookup('retrying'); },
      onExhausted: () => { errors.finish(); if (!cached) setLookup('error'); },
    });
  }, [roomCode, invalidCode, kickedOnEntry, isKicked, previousSeat, enterGame, lookupAttempt]);

  useEffect(() => {
    if (stopCode === 4007) enterGame();
  }, [stopCode, enterGame]);

  const sessionFailures = useRef(0);
  useEffect(() => {
    if (reconnectStatus === 'ready') sessionFailures.current = 0;
    if (reconnectStatus !== 'error' || refusal || lookup !== 'ready') return;
    const timer = setTimeout(() => {
      sessionFailures.current += 1;
      retryReconnect();
    }, backoffDelayMs(sessionFailures.current));
    return () => clearTimeout(timer);
  }, [lookup, reconnectStatus, refusal, retryReconnect]);

  const handleReassign = (playerId: string, teamId: Team, swapWithId?: string) => {
    if (!swapWithId && playerId === myPlayerId) {
      changeTeam(teamId);
    } else if (amIHostLive) {
      socketEmit('reassign_team', { targetId: playerId, teamId, swapWithId });
    }
  };

  const closedMessage = _closedLobbyMessage(room?.status, stopCode);
  const lobbyClosed = !!closedMessage;
  useEffect(() => {
    if (lobbyClosed && roomCode) clearRoomMembership(roomCode);
  }, [lobbyClosed, roomCode]);

  const report = <ReportProblem path={roomPath(roomCode)} roomCode={roomCode} />;

  if (stopCode === 4013) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-felt-glow px-4 text-center text-paper">
        <h1 className="text-2xl font-bold">{t('lobby.continueInOtherTab')}</h1>
        <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
      </main>
    );
  }

  if (stopCode === 4016 || (stopCode === 4015 && needs === 'refused')) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-felt-glow px-4 text-center text-paper" data-testid="safety-stop">
        <h1 className="text-2xl font-bold">
          {stopCode === 4015 ? t('safety.refused') : isSuspensionOver ? t('safety.suspended.over') : t('safety.suspended.title')}
        </h1>
        {stopCode === 4016 && (
          <button type="button" onClick={retryReconnect}
            className="min-h-11 rounded-xl bg-copper px-6 py-3 font-semibold text-felt hover:bg-copper-hover focus-visible:outline-2 focus-visible:outline-sage">
            {t('lobby.tryAgain')}
          </button>
        )}
        <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
      </main>
    );
  }

  if (closedMessage) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-felt-glow px-4 text-center text-paper" data-testid="closed-lobby">
        <h1 className="text-2xl font-bold">{t(closedMessage.title)}</h1>
        <p className="max-w-sm text-sm text-paper-muted">{t(closedMessage.body)}</p>
        <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
        {report}
      </main>
    );
  }

  // ── Session-validation render gates ──────────────────────────
  // These are evaluated AFTER the kicked check (handled below) to avoid
  // delaying the kicked notice with a session-validation spinner.

  function _lookUpAgain() {
    setLookup('loading');
    setLookupAttempt(attempt => attempt + 1);
  }
  const roomFull = stopCode === 4009 || (reconnectStatus === 'no_session' && room && (room.players?.length ?? 0) >= room.player_count);
  if (!kickedOnEntry && !isKicked && (invalidCode || lookup === 'missing' || stopCode === 4004 || roomFull)) {
    const title = invalidCode ? t('game.page.invalidRoomCode') : roomFull ? t('lobby.roomFull') : t('lobby.roomNotFound');
    const body = roomFull ? t('lobby.allSeatsTaken') : t('lobby.thisInviteLinkIsInvalidOrHas');
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-felt-glow px-4 text-center text-paper">
        <h1 className="text-2xl font-bold">{title}</h1>
        <p className="text-paper-muted text-sm">{body}</p>
        {roomFull && (
          <button type="button" onClick={stopCode ? retryReconnect : _lookUpAgain} disabled={lookup === 'loading' || lookup === 'retrying'}
            className="min-h-11 rounded-xl bg-copper px-6 py-3 font-semibold text-felt hover:bg-copper-hover focus-visible:outline-2 focus-visible:outline-sage disabled:opacity-60">
            {t('lobby.tryAgain')}
          </button>
        )}
        <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
        {report}
      </main>
    );
  }

  // ── Reconnecting / session-validating spinner ───────────────────────────
  if (
    !kickedOnEntry && !isKicked &&
    (lookup === 'retrying' || safetyLoading || reconnectStatus === 'loading' || reconnectStatus === 'reconnecting' || recovering || stopCode === 4007)
  ) {
    return (
      <div
        className="animate-delayed-reveal flex min-h-screen items-center justify-center bg-felt-glow text-paper"
        data-testid="reconnecting-screen"
        role="status"
        aria-label={t('lobby.reconnecting')}
      >
        <div className="flex flex-col items-center gap-5 text-paper-muted">
          <CardFan />
          <span className="text-sm tracking-wide">{t('lobby.reconnecting')}</span>
        </div>
      </div>
    );
  }

  // ── Session expired (registered user — both tokens fully expired) ────────
  if (!kickedOnEntry && !isKicked && reconnectStatus === 'session_expired') {
    return (
      <div
        className="flex min-h-screen flex-col items-center justify-center bg-felt-glow text-paper px-4 gap-6"
        role="alert"
        data-testid="session-expired-screen"
      >
        <div className="text-center max-w-sm">
          <div className="text-5xl mb-4" aria-hidden="true">🔐</div>
          <h1 className="text-2xl font-bold text-paper mb-3">{t('lobby.sessionExpired')}</h1>
          <p className="text-paper text-sm mb-4">
            {reconnectError ?? t('lobby.yourSessionHasExpiredPleaseSignIn')}
          </p>
        </div>
        <div className="flex flex-col gap-3 w-full max-w-xs">
          <AccountControls signInOnly />
          <BackToHomeButton variant="felt" onClick={() => router.push('/')} data-testid="session-expired-home-btn" />
          {report}
        </div>
      </div>
    );
  }

  // ── Connection error (backend unreachable, or the room WS was rejected) ──
  if (
    !kickedOnEntry && !isKicked && !recovering &&
    (lookup === 'error' || reconnectStatus === 'error' || wsStatus === 'error')
  ) {
    const retry = lookup === 'error' ? _lookUpAgain : retryReconnect;
    return (
      <div
        className="flex min-h-screen flex-col items-center justify-center bg-felt-glow text-paper px-4 gap-6"
        role="alert"
        data-testid="connection-error-screen"
      >
        <div className="text-center max-w-sm">
          <div className="text-5xl mb-4" aria-hidden="true">📡</div>
          <h1 className="text-2xl font-bold text-paper mb-3">{t('lobby.connectionError')}</h1>
          <p className="text-paper text-sm mb-4">
            {lookup === 'error' ? t('lobby.couldNotReachTheServerPleaseCheck')
              : reconnectStatus === 'error'
              ? (reconnectError ?? t('lobby.couldNotReachTheServerPleaseCheck'))
              : wsError ? playerError({ message: wsError, code: lastErrorCode }, 'lobby.lostConnectionToTheRoom')
              : stopCode ? t('lobby.connectionClosed', { code: stopCode }) : t('lobby.lostConnectionToTheRoom')}
          </p>
        </div>
        <div className="flex flex-col gap-3 w-full max-w-xs">
          <button
            onClick={retry}
            className="
              py-3 px-6 rounded-xl font-semibold
              bg-copper hover:bg-copper-hover text-felt
              transition-colors focus:outline-none focus:ring-2 focus:ring-sage
            "
            data-testid="connection-error-retry-btn"
          >
            {t('lobby.tryAgain')}
          </button>
          <BackToHomeButton variant="felt" onClick={() => router.push('/')} data-testid="connection-error-home-btn" />
          {report}
        </div>
      </div>
    );
  }

  // ── No session — the landing screen is the join form itself ──────────────
  // Who invited you, who's already here, your name, Join. Setting the guest
  // name re-runs useReconnect, which then lets the room socket connect.
  if (!kickedOnEntry && !isKicked && lookup === 'ready' && room && (reconnectStatus === 'no_session' || (rulesFirst && !myWsPlayer))) {
    const host = knowsHost ? room?.players?.find((p) => p.isHost) : undefined;
    // Until the age is known, the form shows no field for a name.
    const typesName = reconnectStatus === 'no_session' && ageGroup === 'adult';
    const handleJoin = async (e: FormEvent) => {
      e.preventDefault();
      if (!typesName) {
        // The answer can mean that a guest who had a name needs another one.
        const mayNeedName = reconnectStatus === 'no_session' || (!account && !previousSeat);
        if (await requireReady() && mayNeedName) await requireGuestName();
        return;
      }
      const err = validateDisplayName(joinName);
      if (err) {
        setJoinAttempted(true);
        return;
      }
      setGuestName(joinName);
    };

    return (
      <div
        className="flex min-h-screen items-center justify-center bg-felt-glow text-paper px-4"
        data-testid="no-session-screen"
      >
        <form
          onSubmit={handleJoin}
          noValidate
          className="
            w-full max-w-sm flex flex-col gap-5 p-6 rounded-2xl
            bg-felt-panel
            border border-sage/30 shadow-xl shadow-black/40
          "
        >
          <div className="text-center">
            <h1 className="text-xl font-bold text-paper">
              {host ? t('rooms.invitedBy', { name: host.displayName }) : t('lobby.youReInvited')}
            </h1>
          </div>

          {room && (
            <div className="flex flex-wrap justify-center gap-2" data-testid="join-roster">
              {room.players?.length ? (
                room.players.map((p) => (
                  <span
                    key={p.userId}
                    aria-hidden={!knowsHost}
                    className={`flex items-center gap-1.5 py-1 rounded-full bg-felt-hover text-paper text-xs ${knowsHost ? 'pl-1 pr-2.5' : 'px-1'}`}
                  >
                    <Avatar displayName={knowsHost ? p.displayName : ''} avatarId={p.avatarId} size="xs" />
                    {knowsHost && p.displayName}
                    {p.isHost && <span aria-label={t('lobby.hostAccessibility')}>👑</span>}
                  </span>
                ))
              ) : (
                <span className="text-paper-muted text-xs">{t('lobby.noOneSHereYet')}</span>
              )}
            </div>
          )}

          {typesName && <label className="flex flex-col gap-1.5 text-sm text-paper">
            {t('lobby.yourName')}
            <input
              autoFocus
              value={joinName}
              maxLength={DISPLAY_NAME_MAX_LENGTH}
              onChange={(e) => {
                setJoinName(e.target.value);
                setJoinAttempted(false);
              }}
              aria-invalid={!!joinError}
              aria-describedby={joinError ? 'join-name-error' : undefined}
              placeholder={t('lobby.eGAda')}
              className="
                px-3 py-2.5 rounded-xl bg-felt-inset text-base text-paper
                border border-sage
                focus:outline-none focus:ring-2 focus:ring-sage
              "
              data-testid="join-name-input"
            />
          </label>}
          {joinError && (
            <p id="join-name-error" role="alert" className="-mt-3 text-red-400 text-xs">
              {joinError}
            </p>
          )}

          <button
            type="submit"
            disabled={typesName && !joinName.trim()}
            className="
              py-3 px-6 rounded-xl font-semibold
              bg-copper hover:bg-copper-hover text-felt
              disabled:opacity-50 disabled:cursor-not-allowed
              transition-colors focus:outline-none focus:ring-2 focus:ring-sage
            "
            data-testid="join-room-btn"
          >
            {t('lobby.joinRoom')}
          </button>
          <LegalNote />
          <LanguageControl />
          <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
        </form>
      </div>
    );
  }

  // ── Kicked dismissal notice ──────────────────────────────────────────────
  // Shown when the player was kicked either before entering (persisted) or
  // during this live session via WebSocket event.
  if (kickedOnEntry || isKicked) {
    return (
      <div
        className="flex min-h-screen flex-col items-center justify-center bg-felt-glow text-paper px-4 gap-6"
        role="alert"
        aria-live="assertive"
        data-testid="kicked-notice"
      >
        <div className="text-center max-w-sm">
          <div className="text-5xl mb-4" aria-hidden="true">🚫</div>
          <h1 className="text-2xl font-bold text-paper mb-3">
            {t('lobby.removedFromRoom')}
          </h1>
          <p className="text-paper text-sm mb-2">
            {kickReason ?? t('lobby.youHaveBeenRemovedFromThisRoom')}
          </p>
        </div>

        <BackToHomeButton variant="felt" onClick={() => router.push('/')} data-testid="kicked-go-home" />
        {report}
      </div>
    );
  }

  // ── Loading skeleton ─────────────────────────────────────────────────────
  if (!room || lookup === 'loading') {
    return (
      <div role="status" aria-label={t('lobby.loadingRoom')} className="animate-delayed-reveal flex min-h-screen items-center justify-center bg-felt-glow text-paper">
        <div className="flex flex-col items-center gap-4 text-paper-muted">
          <CardFan />
          <span className="text-sm">{t('lobby.loadingRoom')}</span>
        </div>
      </div>
    );
  }

  // ── Room lobby ───────────────────────────────────────────────────────────
  const savingSetting = hintsSaving || voiceSaving;
  const passingThrough = botStartRoom === room.code || (startedFromHome && (isStarting || lobbyStarting));
  const seatedCount = wsPlayers.length + reconnectingPlayers.length;
  const takenAvatars = [...wsPlayers, ...reconnectingPlayers].filter(p => p.playerId !== myPlayerId).map(p => p.avatarId);
  const openSeats = Math.max(0, room.player_count - seatedCount);
  const startLabel = openSeats === 0
    ? t('lobby.startGame')
    : t('lobby.startWithBots', { count: openSeats });

  async function _confirmAbandon() {
    if (!room || !bearerToken || closing) return;
    setClosing(true);
    setCloseError(null);
    try {
      await abandonLobby(room.code, bearerToken);
      setRoom({ ...room, status: 'cancelled' });
    } catch (error) {
      setCloseError(() => playerError(error, 'lobby.closeFailed'));
    } finally {
      setClosing(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col items-center bg-felt-glow text-paper px-4 py-6 sm:py-10">
      {/* Background decoration — subtle floating drift */}
      <div
        className="pointer-events-none fixed inset-0 overflow-hidden opacity-5 select-none"
        aria-hidden="true"
      >
        <span className="absolute text-[20rem] -top-16 -right-16 text-gold animate-suit-drift-1">♦</span>
        <span className="absolute text-[14rem] bottom-0 -left-8 text-gold animate-suit-drift-2">♣</span>
      </div>

      <main className="relative z-10 w-full max-w-md flex flex-col gap-4">

        {/* ── Reconnecting banner (roster is kept while the socket is re-established) ── */}
        {(wsStatus === 'disconnected' || wsStatus === 'connecting') && (
          <div
            className="
              flex items-center gap-2 px-4 py-2.5 rounded-xl
              bg-amber-900/30 border border-amber-700/50
              text-amber-300 text-sm font-medium
            "
            role="status"
            aria-live="polite"
            data-testid="reconnecting-banner"
          >
            <CardFan compact />
            {checkingAccount ? t('safety.checking') : wsStatus === 'connecting' && !myWsPlayer ? t('guest.joining') : t('lobby.reconnectingToTheRoom')}
          </div>
        )}

        {/* ── Host-change notification banner ──────────────────────────────── */}
        {hostChangedBanner && (
          <div
            className="
              flex items-center justify-between gap-2 px-4 py-2.5 rounded-xl
              bg-emerald-900/30 border border-emerald-700/50
              text-emerald-300 text-sm font-medium
            "
            role="status"
            aria-live="polite"
            data-testid="host-changed-banner"
          >
            <span className="flex items-center gap-2">
              <span aria-hidden="true">👑</span>
              {hostChangedBanner}
            </span>
            <button
              onClick={() => setHostChangedBanner(null)}
              className="text-emerald-400/60 hover:text-emerald-300 transition-colors"
              aria-label={t('lobby.dismissHostChangeNotification')}
            >
              ✕
            </button>
          </div>
        )}

        <header className="flex flex-col gap-4">
          <LobbyHeading roomCode={room.code} />
          <LobbyInviteButton roomCode={room.code} inviteLink={inviteLink} />
          {myWsPlayer?.isGuest && <LanguageControl />}
          {isAdult && lobbyWaiting && wsStatus === 'connected' && myWsPlayer?.isGuest && !isStarting && !lobbyStarting && (
            <LobbyGuestBanner key={room.code} />
          )}
          {lobbyWaiting && wsStatus === 'connected' && (
            <LobbySetting
              label={t('lobby.memoryHints')}
              description={t('lobby.reviewCluesFromEarlierAsksDuringPlay')}
              enabled={memoryHintsEnabled}
              disabled={savingSetting || isStarting || lobbyStarting}
              onChange={amIHostLive ? changeMemoryHints : undefined}
            />
          )}
          {/* A host sets voice for the room, also without a part in it. */}
          {(isAdult || amIHostLive) && lobbyWaiting && wsPlayers.length > 0 && voiceEnabled != null && (
            <LobbySetting
              label={t('voice.lobbyToggle')}
              description={!isAdult || voiceOff ? t('voice.needsPlayers') : myWsPlayer?.isGuest ? t(isAndroidBuild() ? 'voice.androidBrowserSeat' : 'voice.guestHelp') : hasVoicePlayers ? voiceHelp : t('voice.needsPlayers')}
              showStatus={!myWsPlayer?.isGuest || (amIHostLive && hasVoicePlayers)}
              enabled={hasVoicePlayers && voiceEnabled}
              disabled={!hasVoicePlayers || savingSetting || wsStatus !== 'connected' || isStarting || lobbyStarting}
              onChange={amIHostLive ? changeVoiceEnabled : undefined}
            >
              {voiceOff && <button type="button" aria-haspopup="dialog" onClick={() => void explainVoiceOff()}
                className="min-h-11 text-left text-sm font-semibold text-gold underline underline-offset-4">{t('safety.notice.voice')}</button>}
              {isAdult && myWsPlayer?.isGuest && <LobbyVoiceSignIn roomCode={roomCode} isHost={amIHostLive}
                disabled={wsStatus !== 'connected' || isStarting || lobbyStarting} />}
            </LobbySetting>
          )}
          {amIHostLive && lobbyWaiting && (
            <BotDifficultySelect value={botDifficulty} onChange={_selectBotDifficulty}
              disabled={isStarting || lobbyStarting || wsStatus !== 'connected'} />
          )}
          {myWsPlayer && lobbyWaiting && !isStarting && !lobbyStarting && (
            <LobbyTutorial />
          )}
        </header>

        {/* ── Team columns / waiting area ───────────────────────────────────── */}
        <div className="
          bg-felt-panel border border-sage/30
          rounded-2xl p-5
          animate-lobby-section-in
        " style={{ animationDelay: '160ms' }}>
          <h2 className="mb-3 text-sm font-semibold text-paper uppercase tracking-widest">
            {t('lobby.players')}
            <span className="sr-only" data-testid="lobby-player-count">
              {t('lobby.seatedCount', { joined: seatedCount, total: room.player_count })}
            </span>
          </h2>

          <DraggableLobbyTeamColumns
            avatarReplay={avatarReplay}
            playerCount={room.player_count}
            seats={seats}
            isHost={amIHostLive}
            roomCode={room.code}
            readOnly={!myWsPlayer || wsStatus !== 'connected' || isStarting || lobbyStarting}
            onReassign={handleReassign}
          />

          {/* The avatar pictures weigh over 1 MB and would hold up the game page on a slow line. */}
          {myWsPlayer && !passingThrough && (
            <div className="mt-4 flex flex-col items-center gap-2">
              <span className="text-[0.65rem] font-semibold uppercase tracking-widest text-paper-muted">
                {t('lobby.yourAvatar')}
              </span>
              <RewardCollection roomAvatar={myWsPlayer.avatarId} onAvatar={_selectAvatar} taken={takenAvatars}/>
              <AvatarPicker value={myWsPlayer.avatarId ?? null} onChange={_selectAvatar} taken={takenAvatars} />
            </div>
          )}

          {/* ── Host Kick Controls ────────────────────────
              Visible ONLY when the current user is the room host AND
              at least one player is connected via WebSocket.
              Kick button is rendered next to every non-host player.
              ────────────────────────────────────────────────────── */}
          {amIHostLive && !passingThrough && wsPlayers.length > 0 && (
            <div
              className="mt-4 pt-4 border-t border-sage/30"
              data-testid="host-kick-panel"
            >
              <h3 className="text-xs font-semibold text-paper-muted uppercase tracking-widest mb-2">
                {t('lobby.connectedPlayers')}
              </h3>
              <ul
                className="flex flex-col gap-1.5"
                aria-label={t('lobby.connectedPlayersHostControls')}
              >
                {wsPlayers.map((player) => {
                  const isMe = player.playerId === myPlayerId;
                  const canKick = !player.isHost && !isMe;

                  return (
                    <li
                      key={player.playerId}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 rounded-xl bg-felt-inset border border-sage/20"
                      data-testid={`player-row-${player.playerId}`}
                    >
                      <span className="flex items-center gap-2 text-sm text-paper min-w-0">
                        <span aria-hidden="true" className="flex shrink-0">
                          <Avatar displayName={player.displayName} avatarId={player.avatarId} size="sm" />
                        </span>
                        <span className="truncate">{player.displayName}</span>
                        {isMe && (
                          <span className="text-xs text-paper-muted shrink-0">{t('lobby.youMarker')}</span>
                        )}
                        {player.isHost && (
                          <span className="text-xs text-gold shrink-0">{t('lobby.host')}</span>
                        )}
                      </span>

                      {canKick && (
                        <span className="ml-auto flex shrink-0 gap-3">
                          <button
                            type="button"
                            onClick={() => makeHost(player.playerId)}
                            aria-label={t('lobby.makePlayerHost', { name: player.displayName })}
                            data-testid={`make-host-btn-${player.playerId}`}
                            className="
                              min-h-11 px-3 rounded-lg
                              text-xs font-semibold
                              bg-felt-hover hover:bg-felt-glow
                              text-paper
                              border border-sage/40 hover:border-sage
                              transition-all duration-150
                              focus:outline-none focus:ring-2 focus:ring-gold
                              active:scale-95
                            "
                          >
                            {t('lobby.makeHost')}
                          </button>
                          <KickPlayerButton playerId={player.playerId} name={player.displayName} avatarId={player.avatarId} onKick={kickPlayer} />
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>

        {/* Stays on screen while the settings and seats scroll past. */}
        <div className="lobby-start-bar sticky bottom-0 z-20 -mx-4 flex flex-col gap-2 border-t border-sage/30 bg-felt px-4 py-3 empty:hidden" data-testid="start-game-panel">
          {lobbyStarting && !amIHostLive && (
            <div className="flex flex-col items-center gap-2 text-center" role="status" data-testid="game-starting-notice">
              <CardFan />
              <p className="text-sm font-semibold text-emerald-300">{t('lobby.gameIsStarting')}</p>
              <p className="text-xs text-paper-muted">{t('lobby.theHostHasStartedTheGameRedirecting')}</p>
            </div>
          )}
          {myWsPlayer && (amIHostLive || !lobbyStarting) && (
            <LobbyStartControl isHost={amIHostLive} hostName={wsPlayers.find((player) => player.isHost)?.displayName ?? null}>
              <button
                type="button"
                onClick={() => _startLobbyGame()}
                disabled={savingSetting || isStarting || lobbyStarting || !myPlayerId || wsStatus !== 'connected'}
                aria-busy={isStarting || lobbyStarting}
                data-testid="start-game-btn"
                className="group rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold disabled:cursor-wait disabled:opacity-60"
              >
                <span className="button-face flex min-h-12 items-center justify-center gap-2 rounded-xl bg-copper px-3 py-2 text-sm font-bold text-felt [--button-light:var(--color-copper)] group-enabled:group-hover:bg-copper-hover">
                  {isStarting || lobbyStarting ? <><CardFan compact />{t('lobby.starting')}</> : startLabel}
                </span>
              </button>
            </LobbyStartControl>
          )}
          {wsError && !lobbyStarting && (
            <p className="text-sm text-red-300" role="alert" data-testid="start-game-error">
              {playerError({ message: wsError, code: lastErrorCode })}
            </p>
          )}
        </div>

        {amIHostLive && lobbyWaiting && (
          <>
            <button type="button" onClick={() => abandonDialog.current?.showModal()}
              className="min-h-11 rounded-xl border border-red-600 bg-red-950 px-5 py-2 text-sm font-semibold text-red-100 hover:bg-red-900 focus-visible:outline-2 focus-visible:outline-red-300">
              {t('lobby.abandonLobby')}
            </button>
            <dialog ref={abandonDialog} role="alertdialog" aria-labelledby="abandon-title" aria-describedby="abandon-description"
              onCancel={(event) => { if (closing) event.preventDefault(); }}
              onClose={() => setCloseError(null)}
              className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-sage/50 bg-felt-panel p-6 text-paper shadow-xl backdrop:bg-felt-inset/80">
              <h2 id="abandon-title" className="text-xl font-bold">{t('lobby.abandonThisLobby')}</h2>
              <p id="abandon-description" className="mt-2 text-sm text-paper">{t('lobby.thisClosesTheLobbyForEveryoneIts')}</p>
              {closeError && <p role="alert" className="mt-2 text-sm text-red-300">{closeError}</p>}
              <div className="mt-5 flex flex-wrap justify-end gap-2">
                <button type="button" autoFocus disabled={closing} onClick={() => abandonDialog.current?.close()}
                  className="min-h-11 rounded-lg border border-sage px-4 font-semibold hover:bg-felt-hover focus-visible:outline-2">{t('lobby.cancel')}</button>
                <button type="button" disabled={closing} onClick={_confirmAbandon}
                  className="min-h-11 rounded-lg bg-red-700 px-4 font-semibold text-white hover:bg-red-600 focus-visible:outline-2 disabled:opacity-60">
                  {closing ? <span className="inline-flex items-center gap-2"><CardFan compact />{t('lobby.closing')}</span> : t('lobby.confirmAbandon')}
                </button>
              </div>
            </dialog>
          </>
        )}

        {/* ── Back button ──────────────────────────────────────────────────── */}
        <BackToHomeButton variant="felt" onClick={() => {
          // Saying goodbye frees the seat at once; a dropped connection keeps it for a minute.
          socketEmit('leave');
          router.push('/');
        }} />
        {report}
      </main>
    </div>
  );
}
