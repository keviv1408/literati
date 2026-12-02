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
import { useLanguage } from '@/hooks/useLanguage';
import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { playerError } from '@/lib/playerError';
import { t } from '@/lib/i18n';
import CardFan from '@/components/CardFan';
import { useEffect, useState, useCallback, useRef, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import BackToHomeButton from '@/components/BackToHomeButton';
import { abandonLobby, getRoomByCode, ApiError } from '@/lib/api';
import { gamePath, isAndroidBuild } from '@/lib/appPaths';
import { trackEvent } from '@/lib/analytics';
import { isKickedFromRoom } from '@/lib/kickedRooms';
import {
  saveRoomMembership,
  clearRoomMembership,
  type RoomRole,
} from '@/lib/roomMembership';
import { consumeCreatedRoom } from '@/components/CreateRoomModal';
import { useRoomSocket } from '@/hooks/useRoomSocket';
import { queueOpeningDeal } from '@/lib/openingDeal';
import { useCardDeck } from '@/hooks/useCardDeck';
import { useReconnect } from '@/hooks/useReconnect';
import { useLobbyRecovery } from '@/hooks/useLobbyRecovery';
import { useGuest } from '@/contexts/GuestContext';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayName } from '@/types/user';
import AccountControls from '@/components/AccountControls';
import Avatar from '@/components/Avatar';
import type { Room, Team } from '@/types/room';
import { hasEnoughVoicePlayers } from '@/types/game';
import DraggableLobbyTeamColumns from '@/components/DraggableLobbyTeamColumns';
import { LobbyStartControl, showStartPanel } from '@/components/LobbyStartControl';
import RewardCollection from '@/components/RewardCollection';
import AvatarPicker from '@/components/AvatarPicker';
import LobbyHeading from '@/components/LobbyHeading';
import LobbyInviteButton from '@/components/LobbyInviteButton';
import LobbyTutorial from '@/components/LobbyTutorial';
import LobbySetting from '@/components/LobbySetting';
import LobbyGuestBanner from '@/components/LobbyGuestBanner';
import { buildEmptySeats } from '@/types/lobby';
import type { LobbyPlayer } from '@/types/lobby';

// ── Page component ───────────────────────────────────────────────────────────

interface PageProps {
  params: Promise<{ roomCode: string }>;
}

export default function RoomLobbyPage({ params }: PageProps) {
  useLanguage();
  useCardDeck();
  const router = useRouter();

  // ── Session validation / auto-reconnect ────────────────────────
  // useReconnect validates the stored session (guest bearer token or Supabase
  // JWT) against the backend before the WebSocket can connect. This prevents
  // the socket hook from attempting a connection with a stale or expired token.
  const {
    status: reconnectStatus,
    sessionId: reconnectSessionId,
    bearerToken: baseToken,
    errorMessage: reconnectError,
    retry: retryReconnect,
  } = useReconnect();

  const { setGuestName } = useGuest();
  const abandonDialog = useRef<HTMLDialogElement>(null);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useLocalizedMessage();
  const [joinName, setJoinName] = useState('');
  const [joinAttempted, setJoinAttempted] = useState(false);
  const joinError = joinAttempted ? validateDisplayName(joinName) : null;

  const [room, setRoom] = useState<Room | null>(null);
  const [inviteLink, setInviteLink] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  /** True when viewer arrives via ?spectate=1 URL param. */
  const [isSpectator, setIsSpectator] = useState(false);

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

  // Resolve async params (Next.js 15+ params are Promises)
  const [roomCode, setRoomCode] = useState<string | null>(null);

  // ── Kicked-player state ────────────────────────────────────────
  /**
   * True when localStorage already marks this browser as kicked from this
   * room — checked synchronously on mount so the notice shows before any
   * network fetch.
   */
  const [kickedOnEntry, setKickedOnEntry] = useState(false);

  const bearerToken = reconnectStatus === 'ready' && !kickedOnEntry ? baseToken : null;

  useEffect(() => {
    params.then(({ roomCode: code }) => {
      setRoomCode(code.toUpperCase());
    });
  }, [params]);

  // ── Detect spectator mode from URL query params ────────────────────────────
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    setIsSpectator(params.get('spectate') === '1');
  }, []);

  // ── Check whether already kicked (persisted from a previous session) ──────
  useEffect(() => {
    if (!roomCode) return;
    if (isKickedFromRoom(roomCode)) {
      setKickedOnEntry(true);
      setLoading(false);
    }
  }, [roomCode]);

  // ── Live kick listener ────────────────────────────────────────────────────
  //
  // sessionId is the server-assigned identity returned by useReconnect once
  // the session is validated. Passing null while reconnecting prevents
  // useRoomSocket from opening a WebSocket before auth is confirmed.
  const sessionId = reconnectStatus === 'ready' ? reconnectSessionId : null;

  const handleKickedLive = useCallback(() => {
    // useRoomSocket already called addKickedRoom; we just stop the spinner.
    // Also clear the room membership binding so the stored token cannot be
    // used to sneak back into the room after being kicked.
    if (roomCode) clearRoomMembership(roomCode);
    setLoading(false);
  }, [roomCode]);

  const {
    wsStatus,
    isKicked,
    kickReason,
    emit: socketEmit,
    players: wsPlayers,
    myPlayerId,
    kickPlayer,
    changeTeam,
    setAvatar,
    memoryHintsEnabled,
    hintsSaving,
    changeMemoryHints,
    voiceEnabled,
    voiceSaving,
    changeVoiceEnabled,
    startGame,
    lobbyStarting,
    lastError: wsError,
    errorSeq,
    stopCode,
    hostChangedEvent,
  } = useRoomSocket({
    // Pass null when already kicked so no socket is opened unnecessarily.
    roomCode: kickedOnEntry ? null : roomCode,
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

  // Derive whether the current user is the host by finding their entry in the
  // live WebSocket player list returned by the server. The `isHost` flag is the
  // server's live lobby flag (seeded from either host column, moved by a host
  // transfer), so no client-side spoofing is possible.
  const myWsPlayer = wsPlayers.find((p) => p.playerId === myPlayerId);
  const amIHostLive = myWsPlayer?.isHost ?? false;
  const hasVoicePlayers = hasEnoughVoicePlayers(wsPlayers);
  const canUseLobbyVoice = room?.status === 'waiting' && wsStatus === 'connected' && voiceEnabled &&
    hasVoicePlayers && myWsPlayer?.isGuest === false && !myWsPlayer.isBot && !isSpectator && !isKicked;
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
  const botStartRoom = useRef<string | null>(null);

  const _startLobbyGame = useCallback(() => {
    if (!room || !startGame()) return;
    trackEvent('lobby_game_started', { player_count: room.player_count });
    setIsStarting(true);
  }, [room, startGame]);

  useEffect(() => {
    if (!room || botStartRoom.current !== room.code || !myWsPlayer || wsStatus !== 'connected') return;
    botStartRoom.current = null;
    if (amIHostLive && wsPlayers.length === 1 && room.status === 'waiting' && !lobbyStarting) _startLobbyGame();
  }, [room, myWsPlayer, wsStatus, amIHostLive, wsPlayers.length, lobbyStarting, _startLobbyGame]);

  // Reset isStarting on every server error frame (e.g. start_game rejected),
  // including a repeat of the same message.
  useEffect(() => {
    if (errorSeq > 0) setIsStarting(false);
  }, [errorSeq]);

  // A start request lost with the socket gets no error back, so the host must be able to press Start again.
  useEffect(() => {
    if (wsStatus !== 'connected') setIsStarting(false);
  }, [wsStatus]);

  // ── Navigate to game board when the server triggers lobby-starting ──────────
  // Fires for ALL connected clients (host + players + spectators) when the
  // host starts the game. The redirect goes to /game/<CODE> which is the
  // main game board page.
  useEffect(() => {
    if (!lobbyStarting || !roomCode) return;
    if (!isSpectator) queueOpeningDeal(roomCode);
    router.push(gamePath(roomCode));
  }, [lobbyStarting, roomCode, router, isSpectator]);

  useEffect(() => {
    if (!roomCode || !bearerToken || !myPlayerId) return;
    if (isKicked || kickedOnEntry) return;  // Don't save after being kicked.

    if (isSpectator) return;
    const role: RoomRole = amIHostLive ? 'host' : 'player';
    saveRoomMembership(roomCode, myPlayerId, role);
  }, [roomCode, bearerToken, myPlayerId, amIHostLive, isKicked, kickedOnEntry, isSpectator]);

  // ── Convert live wsPlayers to the seats array used by the team UI ─────────
  // Runs whenever the server broadcasts a room_players snapshot, keeping the
  // displayed seat columns in sync with the authoritative server state.
  useEffect(() => {
    if (!room) return;

    if (wsPlayers.length === 0) {
      // No live data yet — show empty seats so the UI renders "Waiting…"
      setSeats(buildEmptySeats(room.player_count));
      return;
    }

    // Split players by their server-assigned teamId
    const t1 = wsPlayers.filter((p) => p.teamId === 1);
    const t2 = wsPlayers.filter((p) => p.teamId === 2);

    const newSeats = buildEmptySeats(room.player_count);

    // T1 players occupy even seats (0, 2, 4, 6 …)
    t1.forEach((p, i) => {
      const idx = i * 2;
      if (idx < room.player_count) {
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
        };
      }
    });

    // T2 players occupy odd seats (1, 3, 5, 7 …)
    t2.forEach((p, i) => {
      const idx = i * 2 + 1;
      if (idx < room.player_count) {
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
        };
      }
    });

    setSeats(newSeats);
  }, [wsPlayers, room, myPlayerId]);

  // ── Fetch room data (with sessionStorage fast-path) ────────────
  useEffect(() => {
    if (!roomCode) return;
    // Skip the network fetch if we already know the player is kicked.
    if (kickedOnEntry || isKicked) return;

    // Basic format validation — room codes are exactly 6 alphanumeric chars
    const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
    if (!ROOM_CODE_RE.test(roomCode)) {
      setNotFound(true);
      setLoading(false);
      return;
    }

    // Keep the host's lobby available while Android fetches the public link.
    const cached = consumeCreatedRoom(roomCode);
    if (cached) {
      botStartRoom.current = cached.startWithBots ? cached.code : null;
      setRoom(cached);
      setInviteLink(undefined);
      setSeats(buildEmptySeats(cached.player_count));
      setLoading(false);
      if (!isAndroidBuild()) return;
    }

    const controller = new AbortController();

    getRoomByCode(roomCode, controller.signal)
      .then(({ room: fetched, inviteLink }) => {
        if (controller.signal.aborted) return;
        if (cached) {
          setInviteLink(inviteLink);
          return;
        }
        // The lobby has no roster for a game that's already started.
        if (fetched.status === 'in_progress') {
          router.replace(gamePath(fetched.code));
          return;
        }
        setRoom(fetched);
        setInviteLink(inviteLink);
        setSeats(buildEmptySeats(fetched.player_count));
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted || cached) return;
        if (err instanceof ApiError && err.status === 404) {
          setNotFound(true);
        }
        setLoading(false);
      });

    return () => controller.abort();
  }, [roomCode, kickedOnEntry, isKicked, router]);

  const handleReassign = (playerId: string, teamId: Team, swapWithId?: string) => {
    if (!swapWithId && playerId === myPlayerId) {
      changeTeam(teamId);
    } else if (amIHostLive) {
      socketEmit('reassign_team', { targetId: playerId, teamId, swapWithId });
    }
  };

  const lobbyClosed = room?.status === 'cancelled' || (stopCode === 4005 && wsError === 'Lobby closed');
  useEffect(() => {
    if (lobbyClosed && roomCode) clearRoomMembership(roomCode);
  }, [lobbyClosed, roomCode]);

  if (lobbyClosed) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-felt-glow text-paper" data-testid="closed-lobby">
        <h1 className="text-2xl font-bold">{t('lobby.lobbyClosed')}</h1>
        <p>{t('lobby.thisLobbyIsClosedForEveryone')}</p>
        <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
      </main>
    );
  }

  // ── Session-validation render gates ──────────────────────────
  // These are evaluated AFTER the kicked check (handled below) to avoid
  // delaying the kicked notice with a session-validation spinner.

  // ── Reconnecting / session-validating spinner ───────────────────────────
  if (
    !kickedOnEntry && !isKicked &&
    (reconnectStatus === 'loading' || reconnectStatus === 'reconnecting' || recovering)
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
        </div>
      </div>
    );
  }

  // ── Connection error (backend unreachable, or the room WS was rejected) ──
  if (
    !kickedOnEntry && !isKicked && !recovering &&
    (reconnectStatus === 'error' || wsStatus === 'error')
  ) {
    const retry = reconnectStatus === 'error'
      ? retryReconnect
      : () => {
          // A stored room token may be the reason for the rejection.
          if (roomCode) clearRoomMembership(roomCode);
          window.location.reload();
        };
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
            {reconnectStatus === 'error'
              ? (reconnectError ?? t('lobby.couldNotReachTheServerPleaseCheck'))
              : wsError ? playerError(wsError)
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
        </div>
      </div>
    );
  }

  // ── No session — the landing screen is the join form itself ──────────────
  // Who invited you, who's already here, your name, Join. Setting the guest
  // name re-runs useReconnect, which then lets the room socket connect.
  if (!kickedOnEntry && !isKicked && !notFound && !loading && reconnectStatus === 'no_session') {
    const host = room?.players?.find((p) => p.isHost);
    const handleJoin = (e: FormEvent) => {
      e.preventDefault();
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
                    className="flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full bg-felt-hover text-paper text-xs"
                  >
                    <Avatar displayName={p.displayName} avatarId={p.avatarId} size="xs" />
                    {p.displayName}
                    {p.isHost && <span aria-label={t('lobby.hostAccessibility')}>👑</span>}
                  </span>
                ))
              ) : (
                <span className="text-paper-muted text-xs">{t('lobby.noOneSHereYet')}</span>
              )}
            </div>
          )}

          <label className="flex flex-col gap-1.5 text-sm text-paper">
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
                px-3 py-2.5 rounded-xl bg-felt-inset text-paper
                border border-sage
                focus:outline-none focus:ring-2 focus:ring-sage
              "
              data-testid="join-name-input"
            />
          </label>
          {joinError && (
            <p id="join-name-error" role="alert" className="-mt-3 text-red-400 text-xs">
              {joinError}
            </p>
          )}

          <button
            type="submit"
            disabled={!joinName.trim()}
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
      </div>
    );
  }

  // ── Loading skeleton ─────────────────────────────────────────────────────
  if (loading) {
    return (
      <div role="status" aria-label={t('lobby.loadingRoom')} className="animate-delayed-reveal flex min-h-screen items-center justify-center bg-felt-glow text-paper">
        <div className="flex flex-col items-center gap-4 text-paper-muted">
          <CardFan />
          <span className="text-sm">{t('lobby.loadingRoom')}</span>
        </div>
      </div>
    );
  }

  // ── 404 state ────────────────────────────────────────────────────────────
  if (notFound || !room) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-felt-glow text-paper px-4 gap-6">
        <div className="text-center">
          <div className="text-5xl mb-4" aria-hidden="true">🃏</div>
          <h1 className="text-2xl font-bold text-paper mb-2">{t('lobby.roomNotFound')}</h1>
          <p className="text-paper-muted text-sm">
            {t('lobby.thisInviteLinkIsInvalidOrHas')}
          </p>
        </div>
        <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
      </div>
    );
  }

  // ── Room lobby ───────────────────────────────────────────────────────────
  const isCancelled = room.status === 'completed';
  const savingSetting = hintsSaving || voiceSaving;
  const openSeats = Math.max(0, room.player_count - wsPlayers.length);
  const startLabel = openSeats === 0
    ? t('lobby.startGame')
    : t('lobby.startWithBots', { count: openSeats });
  const hasStartPanel = showStartPanel({
    isSpectator,
    amIHost: amIHostLive,
    isCancelled,
    isMatchmaking: Boolean(room.is_matchmaking),
  });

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

        {/* ── Spectator banner ────────────────────────────────────────────── */}
        {isSpectator && (
          <div
            className="
              flex items-center gap-2 px-4 py-2.5 rounded-xl
              bg-amber-900/30 border border-amber-700/50
              text-amber-300 text-sm font-medium
            "
            role="status"
            data-testid="spectator-banner"
          >
            <span aria-hidden="true">👁</span>
            {t('lobby.youAreWatchingAsASpectator')}
          </div>
        )}

        {/* ── Matchmaking banner ───────────────────────────────────────────── */}
        {room.is_matchmaking && (
          <div
            className="
              flex items-center gap-2 px-4 py-2.5 rounded-xl
              bg-blue-900/30 border border-blue-700/50
              text-blue-300 text-sm font-medium
            "
            role="status"
            data-testid="matchmaking-banner"
          >
            <span aria-hidden="true">🎮</span>
            {t('lobby.matchmakingGameTeamsAreAutoAssigned')}
          </div>
        )}

        {/* ── Reconnecting banner (roster is kept while the socket is re-established) ── */}
        {wsPlayers.length > 0 && (wsStatus === 'connecting' || wsStatus === 'disconnected') && (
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
            {t('lobby.reconnectingToTheRoom')}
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
          <LobbyHeading roomCode={hasStartPanel && !isSpectator ? room.code : undefined} />
          {room.status === 'waiting' && wsStatus === 'connected' && myWsPlayer?.isGuest && !isSpectator && !isStarting && !lobbyStarting && (
            <LobbyGuestBanner key={room.code} />
          )}
          {room.status === 'waiting' && wsStatus === 'connected' && (
            <LobbySetting
              label={t('lobby.memoryHints')}
              description={t('lobby.reviewCluesFromEarlierAsksDuringPlay')}
              enabled={memoryHintsEnabled}
              disabled={savingSetting || isStarting || lobbyStarting}
              onChange={amIHostLive && !isSpectator && !room.is_matchmaking ? changeMemoryHints : undefined}
            />
          )}
          {room.status === 'waiting' && wsPlayers.length > 0 && voiceEnabled != null && (
            <LobbySetting
              label={t('voice.lobbyToggle')}
              description={hasVoicePlayers ? voiceHelp : t('voice.needsPlayers')}
              enabled={hasVoicePlayers && voiceEnabled}
              disabled={!hasVoicePlayers || savingSetting || wsStatus !== 'connected' || !!room.is_matchmaking || isStarting || lobbyStarting}
              onChange={amIHostLive && !isSpectator ? changeVoiceEnabled : undefined}
            />
          )}
          {hasStartPanel && (
            <div className="flex flex-col gap-3" data-testid="start-game-panel">
              <div className={amIHostLive ? 'grid grid-cols-2 items-start gap-2' : 'flex flex-col gap-3'}>
                {!isSpectator && <LobbyInviteButton roomCode={room.code} inviteLink={inviteLink} />}
                {myWsPlayer && (amIHostLive || !lobbyStarting) && (
                  <LobbyStartControl
                    isHost={amIHostLive}
                    hostName={wsPlayers.find((player) => player.isHost)?.displayName ?? null}
                  >
                    <button
                      type="button"
                      onClick={_startLobbyGame}
                      disabled={savingSetting || isStarting || lobbyStarting || !myPlayerId || wsStatus !== 'connected'}
                      aria-busy={isStarting || lobbyStarting}
                      data-testid="start-game-btn"
                      className="min-h-12 rounded-xl bg-copper px-3 py-2 text-sm font-bold text-felt hover:bg-copper-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage disabled:cursor-wait disabled:opacity-60"
                    >
                      {isStarting || lobbyStarting ? <span className="inline-flex items-center gap-2"><CardFan compact />{t('lobby.starting')}</span> : startLabel}
                    </button>
                  </LobbyStartControl>
                )}
              </div>
              {wsError && !lobbyStarting && (
                <p className="text-sm text-red-300" role="alert" data-testid="start-game-error">
                  {playerError(wsError)}
                </p>
              )}
            </div>
          )}
          {myWsPlayer && !isSpectator && room.status === 'waiting' && !isStarting && !lobbyStarting && (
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
            {hasStartPanel && (
              <span className="sr-only" data-testid="lobby-player-count">
                {t('lobby.seatedCount', { joined: wsPlayers.length, total: room.player_count })}
              </span>
            )}
          </h2>

          {isCancelled ? (
            <p className="text-sm text-red-400 text-center py-2">
              {t('lobby.roomCompleted')}
              <button
                onClick={() => router.push('/')}
                className="ml-1 underline hover:text-red-300 transition-colors"
              >
                {t('lobby.goHome')}
              </button>
            </p>
          ) : (
            <>
              <DraggableLobbyTeamColumns
                playerCount={room.player_count}
                seats={seats}
                isHost={amIHostLive}
                readOnly={isSpectator || !!room.is_matchmaking || !myWsPlayer || wsStatus !== 'connected' || isStarting || lobbyStarting}
                onReassign={handleReassign}
              />

              {myWsPlayer && !isSpectator && (
                <div className="mt-4 flex flex-col items-center gap-2">
                  <span className="text-[0.65rem] font-semibold uppercase tracking-widest text-paper-muted">
                    {t('lobby.yourAvatar')}
                  </span>
                  <RewardCollection roomAvatar={myWsPlayer.avatarId} onAvatar={setAvatar} taken={wsPlayers.filter(p => p.playerId !== myPlayerId).map(p => p.avatarId)}/>
                  <AvatarPicker value={myWsPlayer.avatarId ?? null} onChange={setAvatar}
                    taken={wsPlayers.filter(p => p.playerId !== myPlayerId).map(p => p.avatarId)} />
                </div>
              )}

              {/* ── Host Kick Controls ────────────────────────
                  Visible ONLY when the current user is the room host AND
                  at least one player is connected via WebSocket.
                  Kick button is rendered next to every non-host player.
                  Spectators never see this panel.
                  ────────────────────────────────────────────────────── */}
              {!isSpectator && amIHostLive && wsPlayers.length > 0 && (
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
                          className="flex items-center justify-between px-3 py-2 rounded-xl bg-felt-inset border border-sage/20"
                          data-testid={`player-row-${player.playerId}`}
                        >
                          <span className="flex items-center gap-2 text-sm text-paper min-w-0">
                            <span aria-hidden="true" className="shrink-0">
                              {player.isHost ? '👑' : '👤'}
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
                            <button
                              type="button"
                              onClick={() => kickPlayer(player.playerId)}
                              aria-label={t('lobby.kickPlayer', { name: player.displayName })}
                              data-testid={`kick-btn-${player.playerId}`}
                              className="
                                ml-3 shrink-0 px-2 py-1 rounded-lg
                                text-xs font-semibold
                                bg-red-900/60 hover:bg-red-700/80
                                text-red-300 hover:text-white
                                border border-red-700/50 hover:border-red-500
                                transition-all duration-150
                                focus:outline-none focus:ring-2 focus:ring-red-500
                                active:scale-95
                              "
                            >
                              {t('lobby.kick')}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>

        {/* ── Matchmaking waiting panel ─────────────────────────────────────
            For matchmaking rooms (no host), show player count progress and
            the auto-start timer notice until the game starts.
            ─────────────────────────────────────────────────────────────── */}
        {room.is_matchmaking && !isSpectator && !lobbyStarting && (
          <div
            className="
              bg-felt-panel border border-sage/30
              rounded-2xl p-5 flex flex-col gap-3
            "
            data-testid="matchmaking-waiting-panel"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-paper-muted uppercase tracking-widest">
                {t('lobby.waitingForPlayers')}
              </span>
              <span
                className={`
                  text-xs font-semibold px-2.5 py-1 rounded-lg
                  ${wsPlayers.length >= room.player_count
                    ? 'bg-emerald-900/60 text-emerald-300 border border-emerald-700/40'
                    : 'bg-felt-inset text-paper border border-sage/30'}
                `}
                aria-label={t('lobby.joinedProgress', { joined: wsPlayers.length, total: room.player_count })}
                data-testid="matchmaking-player-count"
              >
                {t('lobby.joinedCount', { joined: wsPlayers.length, total: room.player_count })}
              </span>
            </div>

            {wsPlayers.length < room.player_count && (
              <p
                className="text-xs text-paper-muted flex items-center gap-1.5"
                role="note"
                data-testid="matchmaking-auto-start-notice"
              >
                <span aria-hidden="true">⏳</span>
                {t('lobby.gameWillStartAutomaticallyWhenAllPlayers')}
              </p>
            )}

            {wsPlayers.length >= room.player_count && (
              <p
                className="text-xs text-emerald-400 flex items-center gap-1.5"
                role="note"
                data-testid="matchmaking-all-joined-notice"
              >
                <span aria-hidden="true">✅</span>
                {t('lobby.allJoined', { count: room.player_count })}
              </p>
            )}
          </div>
        )}

        {/* ── "Game is starting" overlay for non-host players ──────────────
            Once the host starts, non-host connected players also see a
            transitioning message before the redirect fires.
            ─────────────────────────────────────────────────────────────── */}
        {lobbyStarting && !amIHostLive && (
          <div
            className="
              bg-emerald-900/30 border border-emerald-700/40
              rounded-2xl p-5 text-center
              flex flex-col items-center gap-3
            "
            role="status"
            data-testid="game-starting-notice"
          >
            <CardFan />
            <p className="text-sm font-semibold text-emerald-300">
              {t('lobby.gameIsStarting')}
            </p>
            <p className="text-xs text-paper-muted">
              {room.is_matchmaking
                ? t('lobby.allPlayersMatchedRedirectingToTheGame')
                : t('lobby.theHostHasStartedTheGameRedirecting')}
            </p>
          </div>
        )}

        {amIHostLive && !isSpectator && !room.is_matchmaking && room.status === 'waiting' && (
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
        <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
      </main>
    </div>
  );
}
