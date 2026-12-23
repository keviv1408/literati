'use client';

/**
 * useRoomSocket — WebSocket hook for a single room lobby.
 *
 * Protocol (all messages are JSON):
 *
 * On connect: client automatically sends { type: 'join-room', roomCode }
 *
 * Server → client messages handled:
 * ─────────────────────────────────
 * { type: 'connected', playerId, displayName }
 * → Server confirms auth. Hook sends 'join-room' immediately after.
 *
 * { type: 'room-joined', roomCode, playerId, players: LobbyPlayer[] }
 * → Populates the full initial player list (including the current user).
 * Each player has { playerId, displayName, avatarId, isGuest, isHost }.
 *
 * { type: 'player-joined', roomCode, player: LobbyPlayer }
 * → Appends the new arrival to the player list.
 *
 * { type: 'player-kicked', roomCode, playerId, displayName }
 * → Removes the kicked player from the list (broadcast to observers).
 *
 * { type: 'you-were-kicked', roomCode }
 * → Sent only to the kicked client. Sets isKicked=true and fires onKicked.
 *
 * { type: 'player-left', roomCode, playerId, displayName }
 * → Removes the disconnected player from the list.
 *
 * { type: 'kick-confirmed', roomCode, playerId }
 * → Sent only to the host after a successful kick (player already removed
 * from the list by the preceding 'player-kicked' broadcast).
 *
 * Client → server messages:
 * ──────────────────────────
 * { type: 'join-room', roomCode } — sent automatically on connect
 * { type: 'kick-player', roomCode, targetPlayerId } — via kickPlayer()
 * (other types via the generic emit() escape-hatch)
 *
 * @param options.roomCode 6-char room code to join.
 * @param options.sessionId Caller's backend identity (guest sessionId or
 * Supabase user id), when validated by HTTP.
 * @param options.bearerToken Auth token passed as ?token= query param.
 * Pass null to skip connecting (server will reject).
 * @param options.onKicked Optional callback fired once when the server
 * sends 'you-were-kicked' to this client.
 */

import { BOT_DIFFICULTIES, type BotDifficulty } from '@/types/game';
import { t } from '@/lib/i18n';
import { useEffect, useEffectEvent, useRef, useState, useCallback } from 'react';
import { useSafety } from '@/contexts/SafetyContext';
import { addKickedRoom } from '@/lib/kickedRooms';
import { loadGuestSession } from '@/lib/guestSession';
import { getCachedToken } from '@/lib/backendSession';
import { loadRoomMembership } from '@/lib/roomMembership';
import { API_URL } from '@/lib/api';
import { createReconnectingSocket, type ReconnectingSocket } from '@/lib/reconnectingSocket';

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * A single player as broadcast by the server in lobby state messages.
 *
 * `teamId` is present in `room_players` snapshots sent by the room WS server
 * (/ws/room/<CODE>). It is optional so existing callers that still receive
 * the older `room-joined` / `player-joined` incremental events (from the
 * legacy /ws server) continue to compile without changes.
 *
 * `isBot` is populated in `lobby-starting` / `game_starting` snapshots (where
 * bots appear for the first time) and in `room_players` broadcasts from the
 * room WS server when bot seats are included (e.g. after a timer fill).
 */
export interface LobbyPlayer {
  playerId: string;
  displayName: string;
  avatarId: string | null;
  isGuest: boolean;
  /** True for the room creator (host_user_id in Supabase). */
  isHost: boolean;
  /** Team assignment: 1 or 2. Present in room_players snapshots. */
  teamId?: 1 | 2;
  /** True when this player is an AI bot (present in lobby-starting seats). */
  isBot?: boolean;
  /** True when the connection dropped and the server still holds the seat. */
  isReconnecting?: boolean;
}

export type WsStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';

/**
 * Lobby countdown timer state broadcast by the server when the first player
 * joins a room. The timer fires after 2 minutes; if all seats fill before
 * then, the timer is cancelled and the game starts immediately.
 */
export interface LobbyTimerState {
  /** Unix epoch ms when the 2-minute fill timer will fire. */
  expiresAt: number;
}

export interface UseRoomSocketOptions {
  /** 6-character room code. */
  roomCode: string | null;
  /**
   * Caller's backend session identifier:
   * - guest: the sessionId returned by POST /api/auth/guest
   * - registered: the Supabase user UUID from session.user.id
   *
   * May be null when the cached bearer token still needs socket confirmation.
   */
  sessionId: string | null;
  /**
   * Bearer token to authenticate the WebSocket connection (passed as ?token=).
   * - guest: opaque token from getGuestBearerToken()
   * - registered: session.access_token from Supabase
   *
   * Pass null to defer connection.
   */
  bearerToken?: string | null;
  /** Fired once if/when the server sends 'you-were-kicked' to this client. */
  onKicked?: (reason: string) => void;
}

/**
 * Payload emitted when host authority transfers to a new player.
 * Broadcast by the server as `{ type: 'host_changed', newHostId, newHostName }`.
 */
export interface HostChangedEvent {
  /** userId of the player who became the new host. */
  newHostId: string;
  /** Display name of the new host (for showing a notification). */
  newHostName: string;
}

export interface UseRoomSocketResult {
  /** Current WebSocket lifecycle state. */
  wsStatus: WsStatus;
  /**
   * Live player list as maintained by the server.
   * Populated from the 'room-joined' snapshot, then updated via 'player-joined',
   * 'player-kicked', and 'player-left' events.
   */
  players: LobbyPlayer[];
  /** Players whose connection dropped and whose seat the server still holds. */
  reconnectingPlayers: LobbyPlayer[];
  /**
   * This client's server-assigned playerId (from the 'connected' event).
   * Null until the WebSocket handshake completes. Use this to identify the
   * current user's entry in `players` and determine whether they are the host:
   *
   * const myPlayer = players.find(p => p.playerId === myPlayerId);
   * const amIHost = myPlayer?.isHost ?? false;
   */
  myPlayerId: string | null;
  /** True once 'you-were-kicked' is received for this client. */
  isKicked: boolean;
  /** Reason string from the 'you-were-kicked' message, if any. */
  kickReason: string | null;
  /**
   * Most recent host-authority-transfer notification, or null if no transfer
   * has occurred this session. Populated when the server broadcasts
   * `{ type: 'host_changed' }` after the original host's grace window expires.
   * The `room_players` snapshot that follows this message will carry the updated
   * `isHost` flags, so callers may also derive host status directly from `players`.
   */
  hostChangedEvent: HostChangedEvent | null;
  /** True while the server cannot check this player and has not let them in yet. */
  checkingAccount: boolean;
  /**
   * Emit a 'kick-player' event for the given targetPlayerId.
   * Server enforces that only the host may kick; non-hosts receive an error.
   * No-ops silently when the socket is not OPEN.
   *
   * @param targetPlayerId The playerId of the player to kick.
   */
  kickPlayer: (targetPlayerId: string) => void;
  /** Hand the lobby to another connected player (host only, checked by the server). */
  makeHost: (targetPlayerId: string) => void;
  /**
   * Request a team switch for the current player.
   * Sends `{ type: 'change_team', teamId }` to the room WS server.
   * The server enforces capacity limits and broadcasts the updated
   * `room_players` snapshot to ALL connected clients on success.
   * No-ops silently when the socket is not OPEN.
   *
   * @param teamId 1 or 2 — the team to switch to.
   */
  changeTeam: (teamId: 1 | 2) => void;
  /**
   * Change the current player's avatar. Sends `{ type: 'set_avatar', avatarId }`;
   * the server validates the id and broadcasts `room_players`.
   */
  setAvatar: (avatarId: string) => void;
  /**
   * Generic escape-hatch: send any JSON event to the server.
   * No-ops silently when the socket is not OPEN.
   */
  emit: (type: string, payload?: unknown) => void;
  /**
   * Request the server to start the game immediately.
   * Only accepted by the server when the caller is the room host.
   * The server fills any empty seats with bots, updates the room status to
   * 'in_progress', and broadcasts 'lobby-starting' to all connected clients.
   * No-ops silently when the socket is not OPEN.
   */
  startGame: (botDifficulty?: BotDifficulty) => boolean;
  rematchBotDifficulty?: BotDifficulty;
  changeRematchBotDifficulty: (difficulty: BotDifficulty) => boolean;
  memoryHintsEnabled: boolean;
  hintsSaving: boolean;
  changeMemoryHints: (enabled: boolean) => void;
  voiceEnabled: boolean | null;
  voiceSaving: boolean;
  changeVoiceEnabled: (enabled: boolean) => void;
  /**
   * Countdown timer state set when the server broadcasts 'lobby-timer-started'.
   * Null until the first player joins; cleared when the game starts.
   * Use `expiresAt` to drive a countdown UI (e.g. 2:00 → 0:00).
   */
  lobbyTimer: LobbyTimerState | null;
  /**
   * True once the server broadcasts 'lobby-starting', indicating the game
   * is transitioning from the lobby to the in-progress state.
   * Callers can navigate to the game board when this becomes true.
   */
  lobbyStarting: boolean;
  /**
   * Last error message received from the server (non-fatal { type: 'error' }
   * messages). Useful for surfacing validation errors from host commands.
   * Cleared when a new WebSocket connection is opened.
   */
  lastError: string | null;
  lastErrorCode: string | undefined;
  /** Increments on every server error frame, including repeats of the same message. */
  errorSeq: number;
  /** Close code the server stopped the socket with. Null on every new connection and while not in 'error'. */
  stopCode: number | null;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Convert an HTTP(S) base URL to a WS(S) base URL.
 * "http://localhost:3001" → "ws://localhost:3001"
 * "https://api.example.com" → "wss://api.example.com"
 */
function toWsBase(httpUrl: string): string {
  return httpUrl.replace(/^https?/, (proto) =>
    proto === 'https' ? 'wss' : 'ws'
  );
}

// Backend sends `userId`; LobbyPlayer uses `playerId`.
function _toLobbyPlayer(player: LobbyPlayer & { userId?: string }): LobbyPlayer {
  return { ...player, playerId: player.playerId ?? player.userId };
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useRoomSocket({
  roomCode,
  sessionId,
  bearerToken = null,
  onKicked,
}: UseRoomSocketOptions): UseRoomSocketResult {
  const [wsStatus, setWsStatus] = useState<WsStatus>('idle');
  const [memoryHintsEnabled, setMemoryHintsEnabled] = useState(true);
  const [rematchBotDifficulty, setRematchBotDifficulty] = useState<BotDifficulty>();
  const [hintsSaving, setHintsSaving] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean | null>(null);
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [players, setPlayers] = useState<LobbyPlayer[]>([]);
  const [reconnectingPlayers, setReconnectingPlayers] = useState<LobbyPlayer[]>([]);
  const [myPlayerId, setMyPlayerId] = useState<string | null>(null);
  const [isKicked, setIsKicked] = useState(false);
  const [lobbyTimer, setLobbyTimer] = useState<LobbyTimerState | null>(null);
  const [lobbyStarting, setLobbyStarting] = useState(false);
  const [lastError, setLastError] = useState<{ message: string; code?: string } | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const [stopCode, setStopCode] = useState<number | null>(null);
  const [hostChangedEvent, setHostChangedEvent] = useState<HostChangedEvent | null>(null);
  const [checkingAccount, setCheckingAccount] = useState(false);

  // Stable ref to the live socket so emit/kickPlayer don't need re-creation.
  const { syncBlocked } = useSafety();
  const _handleBlocked = useEffectEvent((playerIds: unknown) => { if (Array.isArray(playerIds)) syncBlocked(playerIds); });
  const socketRef = useRef<ReconnectingSocket | null>(null);
  const tokenRef = useRef(bearerToken);
  const hasToken = Boolean(bearerToken);
  const [previousRoom, setPreviousRoom] = useState({ roomCode, sessionId, hasToken });
  if (previousRoom.roomCode !== roomCode || previousRoom.sessionId !== sessionId || previousRoom.hasToken !== hasToken) {
    setPreviousRoom({ roomCode, sessionId, hasToken });
    // Keep the roster during reconnects to the same room.
    if (roomCode && hasToken) {
      setPlayers([]);
      setReconnectingPlayers([]);
      setMyPlayerId(null);
      setIsKicked(false);
      setLobbyTimer(null);
      setLobbyStarting(false);
      setRematchBotDifficulty(undefined);
      setVoiceEnabled(null);
      setVoiceSaving(false);
      setLastError(null);
      setStopCode(null);
      setHostChangedEvent(null);
    }
  }
  useEffect(() => {
    tokenRef.current = bearerToken;
    socketRef.current?.retryWithNewCredentials();
  }, [bearerToken]);

  // Stable ref to roomCode used inside the 'connected' handler to send join-room.
  const roomCodeRef = useRef<string | null>(roomCode);
  useEffect(() => {
    roomCodeRef.current = roomCode;
  });

  // Stable ref for onKicked so we don't re-open the socket on every re-render.
  const onKickedRef = useRef<((reason: string) => void) | undefined>(onKicked);
  useEffect(() => {
    onKickedRef.current = onKicked;
  });

  useEffect(() => {
    // A cached guest token can still authenticate when the HTTP session check times out.
    if (!roomCode || !hasToken) return;

    // Build WebSocket URL.
    // The room WS server listens at /ws/room/<ROOMCODE>; the room code is
    // embedded in the path so the server can route without a join message.
    // Authentication is passed as a ?token= query parameter (browser WS API
    // does not support custom headers).
    const wsBase = toWsBase(API_URL);
    const roomUrl = `${wsBase}/ws/room/${roomCode.toUpperCase()}`;

    const failWith = (code: number, reason: string) => {
      setLastError(reason ? { message: reason } : null);
      setErrorSeq((n) => n + 1);
      setStopCode(code);
      setWsStatus('error');
    };

    const membership = loadRoomMembership(roomCode);
    const guest = sessionId && membership && membership.playerId !== sessionId ? loadGuestSession() : null;
    const cachedGuest = guest && getCachedToken(guest.displayName, guest.sessionId);
    let guestToken = cachedGuest !== tokenRef.current ? cachedGuest : null;

    const onMessage = (msg: Record<string, unknown>) => {
      switch (msg.type) {
        // ── Auth confirmed — record our server identity ──────────────────────
        // The room WS server (/ws/room/<CODE>) sends `{ type: 'connected', userId }`
        // while the legacy lobby server sends `{ type: 'connected', playerId }`.
        // Accept either field so the hook works with both servers.
        case 'memory_hints_changed':
          if (typeof msg.enabled === 'boolean') {
            setMemoryHintsEnabled(msg.enabled);
            setHintsSaving(false);
            setLastError(null);
          }
          break;
        case 'voice_enabled_changed':
          if (typeof msg.enabled === 'boolean') {
            setVoiceEnabled(msg.enabled);
            setVoiceSaving(false);
            setLastError(null);
          }
          break;
        case 'rematch_bot_difficulty_changed': {
          const difficulty = BOT_DIFFICULTIES.find(mode => mode === msg.botDifficulty);
          if (difficulty) setRematchBotDifficulty(difficulty);
          break;
        }
        case 'blocked_players':
          _handleBlocked(msg.blockedPlayerIds);
          break;
        case 'connected': {
          _handleBlocked(msg.blockedPlayerIds);
          setRematchBotDifficulty(BOT_DIFFICULTIES.find(mode => mode === msg.botDifficulty));
          setMemoryHintsEnabled(msg.memoryHintsEnabled !== false);
          setHintsSaving(false);
          setVoiceEnabled(typeof msg.voiceEnabled === 'boolean' ? msg.voiceEnabled : null);
          setVoiceSaving(false);
          const serverPlayerId = msg.userId ?? msg.playerId;
          if (typeof serverPlayerId !== 'string' || !serverPlayerId) break;
          guestToken = null;
          setMyPlayerId(serverPlayerId);
          // The server attaches its message handler right after sending this, so earlier sends would be lost.
          socket.confirm();
          // The room WS server joins the player automatically on connection;
          // still send join-room so the legacy /ws server path also works.
          const code = roomCodeRef.current;
          if (code) socket.send({ type: 'join-room', roomCode: code.toUpperCase() });
          break;
        }

        // ── Full lobby snapshot on successful join ───────────────────────────
        case 'room-joined': {
          const rawPlayers = msg.players;
          if (Array.isArray(rawPlayers)) {
            setPlayers(rawPlayers as LobbyPlayer[]);
          }
          break;
        }

        // ── Incremental: new player arrived ─────────────────────────────────
        case 'player-joined': {
          const newPlayer = msg.player as LobbyPlayer | undefined;
          if (newPlayer) {
            setPlayers((prev) => {
              // Guard against duplicate entries (e.g. reconnect race).
              if (prev.some((p) => p.playerId === newPlayer.playerId)) {
                return prev;
              }
              return [...prev, newPlayer];
            });
          }
          break;
        }

        // ── Incremental: player was kicked (broadcast to observers) ──────────
        case 'player-kicked': {
          const kickedId = msg.playerId as string | undefined;
          if (kickedId) {
            setPlayers((prev) => prev.filter((p) => p.playerId !== kickedId));
          }
          break;
        }

        // ── You personally were kicked ───────────────────────────────────────
        case 'kicked':
        case 'you-were-kicked': {
          if (roomCode) addKickedRoom(roomCode);
          setIsKicked(true);
          socket.close();
          // close() is silent; without this the hook keeps reporting connected on a socket that is gone.
          setWsStatus('disconnected');
          onKickedRef.current?.(t('lobby.youHaveBeenRemovedFromThisRoom'));
          break;
        }

        // ── Incremental: player disconnected voluntarily ─────────────────────
        case 'player-left': {
          const leftId = msg.playerId as string | undefined;
          if (leftId) {
            setPlayers((prev) => prev.filter((p) => p.playerId !== leftId));
          }
          break;
        }

        // ── Full roster snapshot (room WS server, /ws/room/<CODE>) ──────────
        // Sent by the server after every state change: join, leave, kick, or
        // team reassignment. Replaces the entire player list atomically so
        // all clients converge to the same state without incremental merging.
        case 'room_players': {
          const rawPlayers = msg.players;
          if (Array.isArray(rawPlayers)) {
            setPlayers(rawPlayers.map(_toLobbyPlayer));
            // A server from before this field sends none.
            const held = Array.isArray(msg.reconnecting) ? msg.reconnecting : [];
            setReconnectingPlayers(held.map(player => ({ ..._toLobbyPlayer(player), isReconnecting: true })));
          }
          break;
        }

        // ── Lobby fill timer started ──────────────────────────────────────
        // Broadcast when the first human player joins a room lobby.
        // `expiresAt` is epoch-ms; use (expiresAt - Date.now()) for countdown.
        case 'lobby-timer-started': {
          const expiresAt = msg.expiresAt as number | undefined;
          if (typeof expiresAt === 'number' && expiresAt > 0) {
            setLobbyTimer({ expiresAt });
          }
          break;
        }

        // ── Lobby / game transitioning to active gameplay ─────────────────
        // Both event types signal that the room has transitioned from "waiting"
        // to "starting" and all clients should navigate to the game board.
        //
        // 'lobby-starting' — sent by:
        // • roomSocketServer.js (/ws/room/<CODE>) when the host fires
        // start_game.
        // • wsServer.js (/ws) when the lobby fill timer fires or the
        // room reaches capacity.
        //
        // 'game_starting' — forward-compatible alias (same semantics).
        //
        // Payload: { seats: LobbySeat[], botsAdded: string[], roomCode: string }
        case 'lobby-starting':
        case 'game_starting': {
          setLobbyStarting(true);
          setLobbyTimer(null); // timer no longer relevant
          // Update player list with final seats (includes bots).
          // `isBot` must be mapped here so bot seats render BotBadge indicators
          // in the brief pre-navigation lobby snapshot.
          const seats = msg.seats;
          if (Array.isArray(seats)) {
            setPlayers(
              seats.map((s: Record<string, unknown>) => ({
                playerId:    s.playerId    as string,
                displayName: s.displayName as string,
                avatarId:    (s.avatarId   as string | null) ?? null,
                isGuest:     (s.isGuest    as boolean) ?? false,
                isHost:      (s.isHost     as boolean) ?? false,
                teamId:      s.teamId      as 1 | 2 | undefined,
                isBot:       (s.isBot      as boolean) ?? false,
              }))
            );
            setReconnectingPlayers([]);
          }
          break;
        }

        // ── Server-sent non-fatal error ───────────────────────────────────────
        // e.g. "Only the host can start the game", "Team X is full", etc.
        case 'error': {
          setHintsSaving(false);
          setVoiceSaving(false);
          const errMessage = msg.message as string | undefined;
          if (typeof errMessage === 'string') {
            setLastError({ message: errMessage, code: typeof msg.code === 'string' ? msg.code : undefined });
            setErrorSeq((n) => n + 1);
          }
          break;
        }

        // ── Host authority transferred ────────────────────────────────────────
        // Sent by the server when the original host's 30-second grace window
        // expires without a reconnect and a new player has been promoted.
        // The server immediately follows this message with a `room_players`
        // snapshot carrying the updated `isHost` flags — callers relying on
        // the live player list don't need to do anything beyond re-deriving
        // `amIHost` from the updated `players` array.
        // `hostChangedEvent` is exposed so callers can show a toast/banner.
        case 'host_changed': {
          const newHostId   = msg.newHostId   as string | undefined;
          const newHostName = msg.newHostName as string | undefined;
          if (newHostId && newHostName) {
            setHostChangedEvent({ newHostId, newHostName });
          }
          break;
        }

        // ── kick-confirmed, team-reassigned, etc. — ignored here ─────────────
        default:
          break;
      }
    };

    // The helper reconnects on its own, including after a socket that went silent without a close.
    const socket = createReconnectingSocket({
      kind: 'lobby',
      getUrl: () => `${roomUrl}?token=${encodeURIComponent(tokenRef.current ?? '')}${guestToken ? '&resumeGuest=1' : ''}`,
      getInitialMessage: () => guestToken ? { guestToken } : null,
      onMessage,
      onUnchecked: () => setCheckingAccount(true),
      onStatus: (status, stop) => {
        if (status !== 'reconnecting') setCheckingAccount(false);
        if (status === 'error' && stop) failWith(stop.code, stop.reason);
        else {
          setStopCode(null);
          setWsStatus(status === 'reconnecting' ? 'disconnected' : status);
        }
      },
    });
    socketRef.current = socket;

    return () => {
      socket.close();
      socketRef.current = null;
      // close() is silent, so nothing else marks the hook as unconnected.
      setWsStatus('idle');
      setStopCode(null);
      setCheckingAccount(false);
    };
  }, [roomCode, sessionId, hasToken]);

  // ── Stable callbacks ────────────────────────────────────────────────────────

  /**
   * Emit a 'kick-player' event to the server.
   * Only works when the socket is open; server enforces host-only authorization.
   */
  const kickPlayer = useCallback(
    (targetPlayerId: string): void => {
      if (roomCode) socketRef.current?.send({ type: 'kick_player', targetId: targetPlayerId });
    },
    [roomCode]
  );

  const makeHost = useCallback((targetPlayerId: string): void => {
    socketRef.current?.send({ type: 'make_host', targetId: targetPlayerId });
  }, []);

  /**
   * Generic escape-hatch for sending any JSON event to the server.
   * Silently no-ops when the socket is not OPEN.
   */
  const emit = useCallback((type: string, payload?: unknown): void => {
    socketRef.current?.send({ type, ...(payload !== undefined ? { payload } : {}) });
  }, []);

  /**
   * Request a team switch for the current player.
   * Sends `{ type: 'change_team', teamId }` directly (no payload wrapper) so
   * the room WS server can read `message.teamId` without unwrapping.
   * The server enforces capacity limits and broadcasts room_players on success.
   */
  const changeTeam = useCallback((teamId: 1 | 2): void => {
    socketRef.current?.send({ type: 'change_team', teamId });
  }, []);

  const setAvatar = useCallback((avatarId: string): void => {
    socketRef.current?.send({ type: 'set_avatar', avatarId });
  }, []);

  /**
   * Ask the server to start the game immediately.
   * The server validates host authority, fills empty seats with bots,
   * transitions room status to 'in_progress', and broadcasts 'lobby-starting'
   * with the final seat list to all connected clients.
   * No-ops silently when the socket is not OPEN.
   */
  const startGame = useCallback((botDifficulty?: BotDifficulty): boolean => {
    return socketRef.current?.send({ type: 'start_game', botDifficulty }) ?? false;
  }, []);

  return {
    wsStatus,
    memoryHintsEnabled,
    hintsSaving,
    changeMemoryHints(enabled) {
      if (socketRef.current?.send({ type: 'set_memory_hints', enabled })) setHintsSaving(true);
    },
    voiceEnabled,
    voiceSaving,
    changeVoiceEnabled(enabled) {
      if (voiceEnabled !== null && socketRef.current?.send({ type: 'set_voice_enabled', enabled })) setVoiceSaving(true);
    },
    players,
    reconnectingPlayers,
    myPlayerId,
    isKicked,
    kickReason: isKicked ? t('lobby.youHaveBeenRemovedFromThisRoom') : null,
    kickPlayer,
    makeHost,
    changeTeam,
    setAvatar,
    emit,
    startGame,
    rematchBotDifficulty,
    changeRematchBotDifficulty(difficulty) {
      const sent = socketRef.current?.send({ type: 'set_rematch_bot_difficulty', botDifficulty: difficulty }) ?? false;
      if (sent) setRematchBotDifficulty(difficulty);
      return sent;
    },
    lobbyTimer,
    lobbyStarting,
    lastError: lastError?.message ?? null,
    lastErrorCode: lastError?.code,
    errorSeq,
    stopCode,
    hostChangedEvent,
    checkingAccount,
  };
}
