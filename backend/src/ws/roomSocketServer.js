'use strict';

/**
 * Room WebSocket server — /ws/room/<ROOMCODE>
 *
 * Connection URL format:
 * ws(s)://host/ws/room/<ROOMCODE>?token=<bearer>
 *
 * Authentication:
 * Bearer token is resolved against the in-memory guest-session store first,
 * then against Supabase JWT (same order as auth middleware).
 *
 * Server → Client messages:
 * { type: 'connected', userId: string }
 * Sent immediately after a valid connection is established.
 *
 * { type: 'room_players', players: RoomPlayer[] }
 * Broadcast to ALL clients in the room whenever the player list or
 * team assignments change (join, leave, kick, change_team).
 *
 * { type: 'kicked', by: string }
 * Sent to a player just before the server closes their connection.
 *
 * { type: 'error', message: string }
 * Non-fatal error response for invalid host commands.
 *
 * { type: 'lobby-starting', seats: LobbySeat[], roomCode: string }
 * Broadcast to ALL clients when the host starts the game.
 * Contains the final seat list (human players + bots for empty seats).
 * Clients should navigate to the game board upon receiving this message.
 *
 * { type: 'heartbeat' }
 * Sent to every open socket on connect and every 15 seconds.
 *
 * Client → Server messages:
 * { type: 'kick_player', targetId: string }
 * Only accepted from the room host. Kicks the player with the given userId.
 *
 * { type: 'set_avatar', avatarId: string }
 * Changes the sender's avatar (one of the guest store's VALID_AVATAR_IDS).
 *
 * { type: 'change_team', teamId: 1|2 }
 * Any player may switch their own team, subject to capacity constraints.
 * On success the server broadcasts room_players to everyone.
 *
 * { type: 'start_game' }
 * Only accepted from the room host. Fills any empty seats with bots,
 * updates the room status to 'in_progress' in Supabase, and broadcasts
 * 'lobby-starting' with the final seat list to all connected clients.
 *
 * RoomPlayer wire shape (serialised to clients):
 * { userId, displayName, isGuest, isHost, teamId: 1|2 }
 *
 * Close codes:
 * 4000 — Invalid room code format
 * 4001 — Unauthorized (missing or invalid token)
 * 4004 — Room not found
 * 4005 — Room not accepting connections
 * 4010 — Kicked by host
 */

const { queueTableVoice } = require('../lib/tableVoice');
const { chooseLobbyAvatar } = require('../lobby/availableAvatar');
const { getSocketProfile } = require('../sessions/accountProfile');
const { WebSocketServer } = require('ws');
const url = require('url');
const { getGuestSession, updateGuestAvatar, VALID_AVATAR_IDS } = require('../sessions/guestSessionStore');
const { blockPlayer, isBlocked, clearRoom: clearBlocklistRoom } = require('../rooms/roomBlocklist');
const rateLimiter = require('./rateLimiter');
const { closeWithNotice } = require('./closeWs');
const { buildGameSeats, toPublicSeat } = require('../game/gameInitService');
const { persistGameState } = require('../game/gameState');
const { getSupabaseClient } = require('../db/supabase');
const { _startingRooms, _releaseFailedStart, _claimRoomStart, isRoomHost, hostColumns, storedHostId } = require('../rooms/roomHost');
const { cancelLobbyTimer } = require('../matchmaking/lobbyTimer');
const liveGamesStore = require('../liveGames/liveGamesStore');
const {
  HOST_RECONNECT_WINDOW_MS,
  startHostDisconnectTimer,
  cancelHostDisconnectTimer,
  _clearAllTimers: _clearAllHostDisconnectTimers,
} = require('./hostDisconnectTimer');
const {
  getPendingRematch,
  clearPendingRematch,
  hasPendingRematch,
} = require('../game/pendingRematchStore');

// ---------------------------------------------------------------------------
// Game socket server — lazy-loaded to avoid circular dependency at startup
// ---------------------------------------------------------------------------

let _gameSocketServer = null;

/**
 * Lazy-load the game socket server module.
 * Required to avoid circular dependency: roomSocketServer → gameSocketServer
 * @returns {typeof import('../game/gameSocketServer')}
 */
function _getGameServer() {
  if (!_gameSocketServer) {
    _gameSocketServer = require('../game/gameSocketServer');
  }
  return _gameSocketServer;
}

/**
 * Override the game socket server for tests.
 * @param {Object|null} mock
 */
function _setGameServer(mock) {
  _gameSocketServer = mock;
}

// Idempotency guard: tracks rooms currently going through the start sequence
// to prevent double-starts from concurrent host requests or timer races.


// ---------------------------------------------------------------------------
// Supabase client (injectable for tests)
// ---------------------------------------------------------------------------

let _supabaseClientFactory = null;

/**
 * Override the Supabase client factory — used in tests only.
 * @param {Function|null} factory () => supabaseClient — pass null to reset.
 */
function _setSupabaseClientFactory(factory) {
  _supabaseClientFactory = factory;
}

function getSupabase() {
  if (_supabaseClientFactory) return _supabaseClientFactory();
  return getSupabaseClient();
}

// ---------------------------------------------------------------------------
// In-memory room session store
// ---------------------------------------------------------------------------

/**
 * Map<roomCode, Map<userId, ClientEntry>>
 *
 * ClientEntry:
 * ws — live WebSocket
 * userId — backend identity (Supabase UUID or guest sessionId)
 * displayName — player display name
 * isGuest — true for guest sessions
 * isHost — live host flag: seeded from host_user_id or host_guest_id, moved by a host transfer
 * teamId — 1 or 2 (auto-assigned on join, changeable by player)
 *
 * NOTE: spectators are NOT stored here — see roomSpectators below.
 */
const roomClients = new Map();

/**
 * Map<roomCode, Map<userId, SpectatorEntry>>
 *
 * SpectatorEntry:
 * ws — live WebSocket
 * userId — backend identity (same resolution order as player tokens)
 * displayName — spectator display name
 * isGuest — true for guest sessions
 * role — always 'spectator'
 *
 * Spectators are stored separately from players so that:
 * – They are never counted toward team sizes or player-count limits.
 * – They receive all broadcast messages (room_players, lobby-starting, etc.).
 * – Their presence is NOT exposed in room_players snapshots sent to players.
 * – Permission checks (kick, change_team, start_game) operate only on
 * the roomClients map, so spectators automatically cannot perform them.
 */
const roomSpectators = new Map();

/**
 * Map<roomCode, { playerCount: number, isMatchmaking: boolean }>
 * Stores room metadata fetched from DB on first join.
 */
const roomMeta = new Map();

/**
 * Map<roomCode, ReturnType<typeof setTimeout>>
 * Auto-start timer handle for matchmaking rooms.
 * Cancelled when the room fills before the timer fires.
 */
const matchmakingTimers = new Map();

/** How long to wait for matched players before filling with bots (30 s). */
const MATCHMAKING_LOBBY_TIMEOUT_MS = 30 * 1000;

/**
 * Map<roomCode, { previousHostId: string|null }>
 * Tracks pending host-transfer windows in private rooms. An entry exists while
 * no connected player is flagged host; it is removed when a flagged host joins
 * (or when the timer fires and host authority is transferred to the next player).
 *
 * NOTE: The actual timer/tick machinery is managed by hostDisconnectTimer.js.
 */
const hostTransferTimers = new Map();

/**
 * Map<roomCode, ReturnType<typeof setTimeout>>
 *
 * Rematch bot-fill timers.
 *
 * Started by startRematchBotFillTimer() immediately after a rematch is agreed
 * (rematch_start broadcast). Fires after REMATCH_BOT_FILL_TIMEOUT_MS (30 s)
 * if not all original human players have rejoined the room lobby. On expiry,
 * _executeRematchBotFill() fills absent slots with bots and starts the game.
 *
 * Cancelled by cancelRematchBotFillTimer() if all original humans reconnect
 * before the window expires (in that case _executeRematchBotFill is invoked
 * immediately via process.nextTick).
 */
const _rematchBotFillTimers = new Map();

/**
 * How long to wait for rematch players to reconnect to the lobby before
 * auto-filling absent slots with bots and starting the new game (30 s).
 *
 * "After the 30-second window, automatically fill any still-absent
 * player slots with bots at the inherited difficulty and start the new game."
 */
const REMATCH_BOT_FILL_TIMEOUT_MS = 30_000;

// A quiet lobby and a dead connection look the same to a browser; regular traffic lets the client tell them apart.
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_PAYLOAD = JSON.stringify({ type: 'heartbeat' });

function _broadcastHeartbeat(wss) {
  for (const ws of wss.clients) {
    if (ws.readyState === 1 /* OPEN */) ws.send(HEARTBEAT_PAYLOAD);
  }
}

/**
 * Return (or create) the per-room player client Map.
 * @param {string} roomCode
 * @returns {Map<string, Object>}
 */
function getRoomClientMap(roomCode) {
  if (!roomClients.has(roomCode)) {
    roomClients.set(roomCode, new Map());
  }
  return roomClients.get(roomCode);
}

/**
 * Return (or create) the per-room spectator Map.
 * @param {string} roomCode
 * @returns {Map<string, Object>}
 */
function getRoomSpectatorMap(roomCode) {
  if (!roomSpectators.has(roomCode)) {
    roomSpectators.set(roomCode, new Map());
  }
  return roomSpectators.get(roomCode);
}

function _hasConnectedHost(clients) {
  for (const entry of clients.values()) {
    if (entry.isHost) return true;
  }
  return false;
}

/**
 * Auto-assign a team for a newly-joining player.
 *
 * Rules:
 * - Count current T1 and T2 members in the room.
 * - Assign to the team with fewer members; tie → Team 1.
 * - Never exceed playerCount 2 per team.
 *
 * @param {Map<string, Object>} clients - current room clients
 * @param {number} playerCount - max players for the room
 * @returns {1|2}
 */
function autoAssignTeam(clients, playerCount) {
  let t1 = 0;
  let t2 = 0;
  for (const entry of clients.values()) {
    if (entry.teamId === 1) t1++;
    else t2++;
  }
  const max = Math.floor(playerCount / 2);
  if (t1 >= max) return 2;
  if (t2 >= max) return 1;
  return t2 < t1 ? 2 : 1;
}

const departedLobbies = new Map();

function _rememberDeparture(playerId, roomCode) {
  clearTimeout(departedLobbies.get(playerId)?.timer);
  const timer = setTimeout(() => departedLobbies.delete(playerId), 12 * 60 * 60 * 1000);
  timer.unref?.();
  departedLobbies.set(playerId, { roomCode, timer });
}

function recentlyLeftLobby(playerId, roomCode) {
  return departedLobbies.get(playerId)?.roomCode === roomCode;
}

/**
 * Build the serialisable player list for a room.
 * @param {string} roomCode
 * @returns {Array<{userId, displayName, isGuest, isHost, teamId}>}
 */
function getRoomPlayers(roomCode) {
  const clients = roomClients.get(roomCode);
  if (!clients) return [];
  return Array.from(clients.values()).map(
    ({ userId, displayName, avatarId, isGuest, isHost, teamId }) => ({
      userId,
      displayName,
      avatarId: avatarId ?? null,
      isGuest,
      isHost,
      teamId,
    }),
  );
}

// ---------------------------------------------------------------------------
// Host authority transfer
// ---------------------------------------------------------------------------

/**
 * Start a host-transfer countdown for `roomCode`.
 *
 * If a timer is already running for this room the call is a no-op (guards
 * against network-flap scenarios where disconnect fires twice).
 *
 * @param {string} roomCode
 * @param {string} currentHostId userId of the host who just disconnected
 */
/**
 * Start the 60-second host-reconnect countdown for a private room.
 *
 * Uses the hostDisconnectTimer module for the actual timer/tick machinery.
 * Broadcasts:
 * { type: 'host_disconnected', roomCode, expiresAt } — immediately
 * { type: 'host_disconnect_tick', roomCode, remainingMs, expiresAt } — every 5 s
 * { type: 'host_timeout', roomCode } — when 60 s elapses without reconnect
 *
 * @param {string} roomCode
 * @param {string} currentHostId
 */
function _startHostTransferTimer(roomCode, currentHostId, currentHostIsGuest = false) {
  // Don't double-start.
  if (hostTransferTimers.has(roomCode)) return;

  console.log(
    `[RoomWS] Host "${currentHostId}" disconnected from room "${roomCode}". ` +
    `Starting ${HOST_RECONNECT_WINDOW_MS / 1000}s host-reconnect timer.`,
  );

  const { started, expiresAt } = startHostDisconnectTimer(
    roomCode,
    // onTick — broadcast countdown every TICK_INTERVAL_MS
    (code, remainingMs, exp) => {
      broadcast(code, {
        type:        'host_disconnect_tick',
        roomCode:    code,
        remainingMs,
        expiresAt:   exp,
      });
    },
    // onExpiry — host did not reconnect within 60 s; transfer authority
    (code) => {
      hostTransferTimers.delete(code);
      broadcast(code, { type: 'host_timeout', roomCode: code });
      _executeHostTransfer(code, currentHostId, currentHostIsGuest).catch((err) => {
        console.error(`[RoomWS] Host transfer error for room "${code}":`, err.message);
      });
    },
  );

  if (!started) {
    // Should not happen due to the has() guard above, but be defensive.
    console.warn(`[RoomWS] hostDisconnectTimer already active for room "${roomCode}".`);
    return;
  }

  // Track the previous host ID so reconnects can be matched.
  hostTransferTimers.set(roomCode, { previousHostId: currentHostId });

  // Broadcast the start of the countdown to all remaining clients.
  broadcast(roomCode, {
    type:      'host_disconnected',
    roomCode,
    expiresAt,
  });
}

/**
 * Cancel a pending host-disconnect timer (e.g. because the original host
 * reconnected before the 60-second window elapsed).
 *
 * @param {string} roomCode
 */
function _cancelHostTransferTimer(roomCode) {
  const entry = hostTransferTimers.get(roomCode);
  if (!entry) return;
  cancelHostDisconnectTimer(roomCode);
  hostTransferTimers.delete(roomCode);
  console.log(`[RoomWS] Host-disconnect timer cancelled for room "${roomCode}".`);
}

async function _executeHostTransfer(roomCode, previousHostId = null, previousHostIsGuest = false) {
  const clients = roomClients.get(roomCode);
  if (!clients?.size) return;
  const [candidateId, candidate] = clients.entries().next().value;
  let newHostId = candidateId;
  let newHostIsGuest = candidate.isGuest;
  try {
    let query = getSupabase().from('rooms').update(hostColumns(candidateId, candidate.isGuest))
      .eq('code', roomCode).eq('status', 'waiting').eq('is_matchmaking', false);
    query = previousHostId
      ? query.eq(previousHostIsGuest ? 'host_guest_id' : 'host_user_id', previousHostId)
      : query.is('host_user_id', null).is('host_guest_id', null);
    const { data, error } = await query.select('code').maybeSingle();
    if (error) throw error;
    if (!data) {
      // An earlier transfer may have committed even though its response was lost.
      const current = await getSupabase().from('rooms').select('status, host_user_id, host_guest_id')
        .eq('code', roomCode).maybeSingle();
      if (current.error) throw current.error;
      if (current.data?.status !== 'waiting') return;
      newHostId = storedHostId(current.data);
      newHostIsGuest = Boolean(current.data.host_guest_id);
    }
  } catch (err) {
    console.error('[RoomWS] Host transfer failed:', roomCode, err.message);
    if (roomClients.get(roomCode) === clients && clients.size && !_hasConnectedHost(clients)) {
      _startHostTransferTimer(roomCode, previousHostId, previousHostIsGuest);
    }
    return;
  }

  if (roomClients.get(roomCode) !== clients || !clients.size) return;
  for (const [id, entry] of clients) entry.isHost = id === newHostId;
  const newHostEntry = clients.get(newHostId);
  if (!newHostEntry) {
    _startHostTransferTimer(roomCode, newHostId, newHostIsGuest);
    return;
  }
  _cancelHostTransferTimer(roomCode);

  // Notify all connected clients of the authority change.
  broadcast(roomCode, {
    type:        'host_changed',
    newHostId,
    newHostName: newHostEntry.displayName,
  });

  // Broadcast the updated player list so all isHost crown icons refresh.
  broadcast(roomCode, {
    type:          'room_players',
    players:       getRoomPlayers(roomCode),
    isMatchmaking: false, // host transfer only applies to private rooms
  });
}

/**
 * Send a JSON message to every OPEN client in a room — both players AND
 * spectators. All lobby state transitions (room_players updates, game start)
 * are visible to spectators so they can follow the lobby and navigate to the
 * game page when it starts.
 *
 * @param {string} roomCode
 * @param {Object} message
 */
function broadcast(roomCode, message) {
  const payload = JSON.stringify(message);

  // ── Players ───────────────────────────────────────────────────────────────
  const clients = roomClients.get(roomCode);
  if (clients) {
    for (const entry of clients.values()) {
      if (entry.ws.readyState === 1 /* OPEN */) {
        entry.ws.send(payload);
      }
    }
  }

  // ── Spectators ────────────────────────────────────────────────────────────
  const spectators = roomSpectators.get(roomCode);
  if (spectators) {
    for (const entry of spectators.values()) {
      if (entry.ws.readyState === 1 /* OPEN */) {
        entry.ws.send(payload);
      }
    }
  }
}

/**
 * Send a JSON message to spectators ONLY (not to players).
 * @param {string} roomCode
 * @param {Object} message
 */
function broadcastToSpectators(roomCode, message) {
  const spectators = roomSpectators.get(roomCode);
  if (!spectators) return;
  const payload = JSON.stringify(message);
  for (const entry of spectators.values()) {
    if (entry.ws.readyState === 1 /* OPEN */) {
      entry.ws.send(payload);
    }
  }
}

// ---------------------------------------------------------------------------
// Token resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a bearer token to a user identity.
 *
 * Resolution order (mirrors auth middleware):
 * 1. Guest session store — cheap in-memory lookup.
 * 2. Supabase JWT — for registered users.
 *
 * @param {string|null} token
 * @returns {Promise<{userId: string, displayName: string, isGuest: boolean, guestRecoveryKey?: string|null}|null>}
 */
async function resolveUserFromToken(token) {
  if (!token) return null;

  // 1. Guest session
  const guestSession = getGuestSession(token);
  if (guestSession) {
    return {
      userId: guestSession.sessionId,
      displayName: guestSession.displayName,
      avatarId: guestSession.avatarId ?? null,
      isGuest: true,
      guestRecoveryKey: guestSession.recoveryKey ?? null,
    };
  }

  // 2. Supabase JWT
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;

    const { user } = data;
    return {
      userId: user.id,
      ...await getSocketProfile(supabase, user),
      isGuest: false,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Room DB lookup
// ---------------------------------------------------------------------------

const JOINABLE_STATUSES = ['waiting', 'starting'];
const pendingRoomLookups = new Map();
const _closureChecks = new Map();

/**
 * Fetch minimal room metadata from Supabase — also retrieves spectator_token
 * so the WS connection handler can validate a private-room spectator request.
 *
 * @param {string} roomCode
 * @returns {Promise<{host_user_id: string, status: string, player_count: number, is_matchmaking: boolean, spectator_token: string}|null>}
 */
async function fetchRoomMetaWithToken(roomCode) {
  try {
    const supabase = getSupabase();
    const { data: room, error } = await supabase
      .from('rooms')
      .select('host_user_id, status, player_count, is_matchmaking, memory_hints_enabled, spectator_token')
      .eq('code', roomCode)
      .maybeSingle();

    if (error || !room) return null;
    return room;
  } catch {
    return null;
  }
}

/**
 * Fetch minimal room metadata from Supabase (connection-time check).
 * @param {string} roomCode
 * @returns {Promise<{id: string, host_user_id: string|null, host_guest_id: string|null, status: string, player_count: number, is_matchmaking: boolean}|null>}
 */
async function fetchRoomMeta(roomCode) {
  try {
    const supabase = getSupabase();
    const { data: room, error } = await supabase
      .from('rooms')
      .select('id, host_user_id, host_guest_id, status, player_count, is_matchmaking, memory_hints_enabled')
      .eq('code', roomCode)
      .maybeSingle();

    if (error || !room) return null;
    return room;
  } catch {
    return null;
  }
}

async function _setMemoryHints(ws, roomCode, userId, isGuest, enabled) {
  try {
    const { data, error } = await getSupabase().from('rooms')
      .update({ memory_hints_enabled: enabled })
      .eq('code', roomCode).eq('status', 'waiting').eq('is_matchmaking', false)
      .eq(isGuest ? 'host_guest_id' : 'host_user_id', userId)
      .select('memory_hints_enabled').maybeSingle();
    if (!error && data) {
      broadcast(roomCode, { type: 'memory_hints_changed', enabled: data.memory_hints_enabled });
      return;
    }
  } catch (err) {
    console.error('[RoomWS] Could not update memory hints:', err.message);
  }
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', message: 'Could not change memory hints. Check that the lobby is still open.' }));
}

/**
 * Fetch full room metadata needed for game creation.
 * @param {string} roomCode
 * @returns {Promise<{
 * id: string,
 * host_user_id: string,
 * status: string,
 * player_count: number,
 * card_removal_variant: string,
 * spectator_token: string,
 * }|null>}
 */
async function fetchRoomMetaFull(roomCode) {
  try {
    const supabase = getSupabase();
    const { data: room, error } = await supabase
      .from('rooms')
      .select('id, host_user_id, host_guest_id, is_matchmaking, status, player_count, card_removal_variant, spectator_token')
      .eq('code', roomCode)
      .maybeSingle();

    if (error || !room) return null;
    return room;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Kick handler (extracted for testability)
// ---------------------------------------------------------------------------

/**
 * Process a kick_player message from a connected client.
 *
 * Rules:
 * - Only the host may kick.
 * - Host cannot kick themselves.
 * - Target must be present in the room.
 *
 * @param {{
 * ws: import('ws'),
 * userId: string,
 * displayName: string,
 * isHost: boolean,
 * roomCode: string,
 * clients: Map<string, Object>
 * }} ctx
 * @param {{ type: string, targetId?: string, payload?: { targetId?: string } }} message
 */
function handleKickPlayer(ctx, message) {
  const { ws, userId, displayName, isHost, roomCode, clients } = ctx;
  // Support both flat { targetId } and wrapped { payload: { targetId } }
  const rawTargetId = message.targetId ?? message.payload?.targetId;
  const targetId =
    typeof rawTargetId === 'string' ? rawTargetId.trim() : null;

  // Authorization
  if (!isHost) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Only the host can kick players' }),
    );
    return;
  }

  // Validation
  if (!targetId) {
    ws.send(JSON.stringify({ type: 'error', message: 'targetId is required' }));
    return;
  }

  if (targetId === userId) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Cannot kick yourself' }),
    );
    return;
  }

  const targetEntry = clients.get(targetId);
  if (!targetEntry) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Player not found in room' }),
    );
    return;
  }

  blockPlayer(roomCode, targetId);

  // Notify and disconnect target
  if (targetEntry.ws.readyState === 1 /* OPEN */) {
    targetEntry.ws.send(
      JSON.stringify({ type: 'kicked', by: displayName }),
    );
    closeWithNotice(targetEntry.ws, 4010, 'Kicked by host');
  }

  // Remove from room immediately (before the close event fires)
  clients.delete(targetId);

  // Broadcast updated player list
  broadcast(roomCode, {
    type: 'room_players',
    players: getRoomPlayers(roomCode),
  });
}

// ---------------------------------------------------------------------------
// Change-team handler
// ---------------------------------------------------------------------------

/**
 * Process a change_team message from a connected client.
 *
 * Rules:
 * - Any player may request a team change for themselves.
 * - The target team must not already be at capacity (playerCount 2 members).
 *
 * On success:
 * - Updates the in-memory teamId for the requesting player.
 * - Broadcasts room_players to ALL clients in the room (including the sender).
 *
 * @param {{
 * ws: import('ws'),
 * userId: string,
 * roomCode: string,
 * clients: Map<string, Object>
 * }} ctx
 * @param {{ type: string, teamId?: number, payload?: { teamId?: number } }} message
 */
function handleChangeTeam(ctx, message) {
  const { ws, userId, roomCode, clients } = ctx;

  // Support both flat { teamId } and wrapped { payload: { teamId } }
  const rawTeamId = message.teamId ?? message.payload?.teamId;
  const teamId = Number(rawTeamId);

  if (teamId !== 1 && teamId !== 2) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'teamId must be 1 or 2' }),
    );
    return;
  }

  const entry = clients.get(userId);
  if (!entry) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Player not found in room' }),
    );
    return;
  }

  // No-op: already on the requested team
  if (entry.teamId === teamId) return;

  // Check capacity
  const meta = roomMeta.get(roomCode);
  const playerCount = meta?.playerCount || 6;
  const maxPerTeam = Math.floor(playerCount / 2);

  let targetTeamCount = 0;
  for (const e of clients.values()) {
    if (e.teamId === teamId) targetTeamCount++;
  }

  if (targetTeamCount >= maxPerTeam) {
    ws.send(
      JSON.stringify({
        type: 'error',
        message: `Team ${teamId} is full (max ${maxPerTeam} players)`,
      }),
    );
    return;
  }

  // Apply the change
  entry.teamId = teamId;

  // Broadcast updated player list to ALL clients (including the requester)
  broadcast(roomCode, {
    type: 'room_players',
    players: getRoomPlayers(roomCode),
  });
}

// ---------------------------------------------------------------------------
// Set-avatar handler
// ---------------------------------------------------------------------------

/**
 * Process a set_avatar message from a player.
 * Expected shape: { type: 'set_avatar', avatarId: string }
 *
 * Updates the in-memory entry (so the game seats inherit it), persists it on
 * the guest session (so a refresh keeps it), and broadcasts room_players.
 */
function handleSetAvatar(ctx, message) {
  const { ws, userId, roomCode, clients } = ctx;
  const { avatarId } = message;

  if (!VALID_AVATAR_IDS.includes(avatarId)) {
    ws.send(
      JSON.stringify({
        type: 'error',
        message: `avatarId must be one of: ${VALID_AVATAR_IDS.join(', ')}`,
      }),
    );
    return;
  }

  const entry = clients.get(userId);
  if (!entry) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Player not found in room' }),
    );
    return;
  }

  if (entry.avatarId === avatarId) return;

  if (Array.from(clients.values()).some(player => player.avatarId === avatarId)) {
    ws.send(JSON.stringify({ type: 'error', message: 'Avatar already taken' }));
    return;
  }

  entry.avatarId = avatarId;
  if (entry.isGuest) updateGuestAvatar(userId, avatarId);

  broadcast(roomCode, {
    type: 'room_players',
    players: getRoomPlayers(roomCode),
  });
}

// ---------------------------------------------------------------------------
// Reassign-team handler (host-driven, )
// ---------------------------------------------------------------------------

/**
 * Process a reassign_team message from the host.
 *
 * Allows the room host to move any OTHER player to a different team, subject
 * to the same per-team capacity constraint used by handleChangeTeam.
 *
 * Rules:
 * - Only the host may reassign.
 * - The host uses change_team for a solo move and may include themselves in a swap.
 * - Target must be present in the room.
 * - A full lobby requires a named opponent for an atomic swap.
 *
 * @param {{
 * ws: import('ws'),
 * userId: string,
 * isHost: boolean,
 * roomCode: string,
 * clients: Map<string, Object>
 * }} ctx
 * @param {{ type: string, targetId?: string, teamId?: number, swapWithId?: string, payload?: { targetId?: string, teamId?: number, swapWithId?: string } }} message
 */
function handleReassignTeam(ctx, message) {
  const { ws, userId, isHost, roomCode, clients } = ctx;

  // Support both flat { targetId, teamId } and wrapped { payload: { ... } }
  const rawTargetId = message.targetId ?? message.payload?.targetId;
  const targetId =
    typeof rawTargetId === 'string' ? rawTargetId.trim() : null;

  const rawTeamId = message.teamId ?? message.payload?.teamId;
  const teamId = Number(rawTeamId);

  // Authorization
  if (!isHost) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Only the host can reassign teams' }),
    );
    return;
  }

  // Validation
  if (!targetId) {
    ws.send(JSON.stringify({ type: 'error', message: 'targetId is required' }));
    return;
  }

  if (teamId !== 1 && teamId !== 2) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'teamId must be 1 or 2' }),
    );
    return;
  }

  const swapWithId = message.swapWithId ?? message.payload?.swapWithId;
  if (targetId === userId && swapWithId === undefined) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Use change_team to switch your own team' }),
    );
    return;
  }

  const targetEntry = clients.get(targetId);
  if (!targetEntry) {
    ws.send(
      JSON.stringify({ type: 'error', message: 'Player not found in room' }),
    );
    return;
  }

  const meta = roomMeta.get(roomCode);
  const playerCount = meta?.playerCount || 6;
  const maxPerTeam = Math.floor(playerCount / 2);

  if (swapWithId !== undefined) {
    const opponent = clients.get(swapWithId);
    if (_startingRooms.has(roomCode) || meta?.isMatchmaking || clients.size !== playerCount ||
        !opponent || opponent.teamId !== teamId || targetEntry.teamId === teamId) {
      ws.send(JSON.stringify({ type: 'error', message: 'The lobby changed. Choose two players on opposite teams to swap.' }));
      return;
    }
    opponent.teamId = targetEntry.teamId;
    targetEntry.teamId = teamId;
    broadcast(roomCode, { type: 'room_players', players: getRoomPlayers(roomCode) });
    return;
  }

  if (targetEntry.teamId === teamId) return;

  let targetTeamCount = 0;
  for (const e of clients.values()) {
    if (e.teamId === teamId) targetTeamCount++;
  }

  if (targetTeamCount >= maxPerTeam) {
    ws.send(
      JSON.stringify({
        type: 'error',
        message: `Team ${teamId} is full (max ${maxPerTeam} players)`,
      }),
    );
    return;
  }

  // Apply the reassignment
  targetEntry.teamId = teamId;

  // Broadcast updated player list to ALL clients (including the host)
  broadcast(roomCode, {
    type: 'room_players',
    players: getRoomPlayers(roomCode),
  });
}

// ---------------------------------------------------------------------------
// Game-start validation helpers
// ---------------------------------------------------------------------------

/**
 * Validate whether the current player state permits starting the game.
 *
 * Server-enforced rules:
 * 1. At least one human player must be present (host must be connected).
 * 2. Total human player count must not exceed the configured playerCount (6 or 8).
 * 3. Neither team may have more than Math.floor(playerCount 2) human
 * players — remaining seats are filled by bots in the alternating layout,
 * so exceeding the per-team cap would produce an unbalanced game.
 *
 * This function is pure (no side-effects) and is called by both the WebSocket
 * handler (start_game message) and the REST endpoint POST /api/rooms/:code/start.
 *
 * @param {Map<string, Object>} clients Current room clients (userId → entry).
 * @param {number} playerCount Room's configured player count (6 or 8).
 * @returns {{ valid: boolean, error?: string, errorCode?: string }}
 */
function validateStartGame(clients, playerCount) {
  const humanCount = clients.size;

  if (humanCount === 0) {
    return {
      valid:     false,
      error:     'At least one player must be in the room to start the game',
      errorCode: 'NO_PLAYERS',
    };
  }

  if (humanCount > playerCount) {
    return {
      valid:     false,
      error:     `Too many players: ${humanCount} exceeds the room capacity of ${playerCount}`,
      errorCode: 'TOO_MANY_PLAYERS',
    };
  }

  const maxPerTeam = Math.floor(playerCount / 2);
  let team1Count = 0;
  let team2Count = 0;

  for (const entry of clients.values()) {
    if (entry.teamId === 1) team1Count++;
    else team2Count++;
  }

  if (team1Count > maxPerTeam) {
    return {
      valid:     false,
      error:     `Team 1 has ${team1Count} players but the maximum per team is ${maxPerTeam} for a ${playerCount}-player game. Please rebalance the teams before starting.`,
      errorCode: 'TEAM_IMBALANCED',
    };
  }

  if (team2Count > maxPerTeam) {
    return {
      valid:     false,
      error:     `Team 2 has ${team2Count} players but the maximum per team is ${maxPerTeam} for a ${playerCount}-player game. Please rebalance the teams before starting.`,
      errorCode: 'TEAM_IMBALANCED',
    };
  }

  return { valid: true };
}

/**
 * Convert the current room clients to a sorted LobbySeat array
 * (human players only — bots are appended by fillWithBots afterwards).
 *
 * This is an array-returning wrapper around buildOccupiedSeats() for callers
 * that need an Array rather than a Map (e.g. the REST endpoint).
 *
 * @param {Map<string, Object>} clients Current room clients.
 * @param {number} playerCount Room's configured player count.
 * @returns {Array<Object>} Human-only seat descriptors, sorted by seatIndex.
 */
function buildSeatsFromClients(clients, playerCount) {
  const occupiedMap = buildOccupiedSeats(clients, playerCount);
  return Array.from(occupiedMap.values()).sort((a, b) => a.seatIndex - b.seatIndex);
}

// ---------------------------------------------------------------------------
// Start-game handler (host-driven, )
// ---------------------------------------------------------------------------

/**
 * Build a Map<seatIndex, LobbySeat> from the current live client map.
 *
 * Rules (mirrors the visual seat layout):
 * - Team-1 clients → even seat indices: 0, 2, 4, 6
 * - Team-2 clients → odd seat indices: 1, 3, 5, 7
 *
 * The n-th Team-1 player gets seat n*2; the n-th Team-2 player gets n*2+1.
 * Only the first (playerCount/2) members per team are assigned seats; extra
 * players are dropped (which should not occur under normal lobby rules).
 *
 * @param {Map<string, Object>} clients - Current roomClients map for the room.
 * @param {number} playerCount - Total seat capacity (6 or 8).
 * @returns {Map<number, Object>} - seatIndex → LobbySeat-shaped object.
 */
function buildOccupiedSeats(clients, playerCount) {
  const t1 = [];
  const t2 = [];
  for (const entry of clients.values()) {
    if (entry.teamId === 1) t1.push(entry);
    else                    t2.push(entry);
  }

  const maxPerTeam = Math.floor(playerCount / 2);

  /** @type {Map<number, Object>} */
  const occupiedSeats = new Map();

  t1.slice(0, maxPerTeam).forEach((p, i) => {
    const seatIndex = i * 2;
      occupiedSeats.set(seatIndex, {
      seatIndex,
      playerId:    p.userId,
      displayName: p.displayName,
      avatarId:    p.avatarId ?? null,
      teamId:      /** @type {1} */ (1),
      isBot:       false,
      isGuest:     p.isGuest,
      isHost:      p.isHost,
      ...(p.guestRecoveryKey ? { guestRecoveryKey: p.guestRecoveryKey } : {}),
    });
  });

  t2.slice(0, maxPerTeam).forEach((p, i) => {
    const seatIndex = i * 2 + 1;
    occupiedSeats.set(seatIndex, {
      seatIndex,
      playerId:    p.userId,
      displayName: p.displayName,
      avatarId:    p.avatarId ?? null,
      teamId:      /** @type {2} */ (2),
      isBot:       false,
      isGuest:     p.isGuest,
      isHost:      p.isHost,
      ...(p.guestRecoveryKey ? { guestRecoveryKey: p.guestRecoveryKey } : {}),
    });
  });

  return occupiedSeats;
}

/**
 * Process a start_game message from the host.
 *
 * This is the primary game-start entry point for clients connected to
 * /ws/room/<CODE>. It:
 *
 * 1. Verifies the requester is the room host.
 * 2. Fetches full room metadata (id, variant) from Supabase and confirms
 * the room is still in 'waiting' status.
 * 3. Builds a seat snapshot from the live roomClients map.
 * 4. Fills empty seats with bot players (botFiller.fillWithBots).
 * 5. Creates the in-memory game state via gameSocketServer.createGame().
 * 6. Updates Supabase room status to 'starting' — this prevents new players
 * from joining via the room WS and signals the game page to accept WS
 * connections.
 * 7. Broadcasts { type: 'lobby-starting', seats, botsAdded, roomCode } to
 * ALL connected clients (human players AND spectators) so they navigate
 * to /game/<roomCode>.
 * 8. Asynchronously persists the game state (transitions status → 'in_progress').
 * 9. Schedules the first bot turn if the opening player is a bot.
 *
 * @param {{
 * ws: import('ws'),
 * userId: string,
 * isHost: boolean,
 * roomCode: string,
 * clients: Map<string, Object>
 * }} ctx
 */
async function handleStartGame(ctx) {
  const { ws, isHost, roomCode, clients } = ctx;

  // Before the lock and the room read, so a non-host cannot hold the lock against the host.
  if (!isHost) {
    ws.send(
      JSON.stringify({
        type:    'error',
        code:    'HOST_ONLY',
        message: 'Only the host can start the game',
      }),
    );
    return;
  }

  // ── Idempotency guard ──────────────────────────────────────────────────────
  // Prevent duplicate game-start sequences from concurrent calls.
  if (_startingRooms.has(roomCode)) {
    ws.send(
      JSON.stringify({
        type:    'error',
        code:    'ALREADY_STARTING',
        message: 'Game start is already in progress for this room',
      }),
    );
    return;
  }
  _startingRooms.add(roomCode);

  try {
    // ── Fetch full room metadata from Supabase ────────────────────────────────
    const dbRoom = await fetchRoomMetaFull(roomCode);
    if (!dbRoom) {
      ws.send(JSON.stringify({ type: 'error', message: 'Room not found' }));
      return;
    }

    if (dbRoom.status !== 'waiting') {
      ws.send(
        JSON.stringify({
          type:    'error',
          code:    'ROOM_NOT_WAITING',
          message: 'Game has already started or room is no longer active',
        }),
      );
      return;
    }

    if (dbRoom.is_matchmaking) {
      ws.send(
        JSON.stringify({
          type:    'error',
          code:    'MATCHMAKING_ROOM',
          message: 'Matchmaking games start automatically',
        }),
      );
      return;
    }

    const playerCount = dbRoom.player_count || 6;
    const variant     = dbRoom.card_removal_variant || 'remove_7s';
    const roomId      = dbRoom.id;

    // ── Validate player count and team balance ───────────────────
    // Server-enforced: checks that no team exceeds playerCount/2 humans and that
    // the lobby is not empty. Bots will fill any remaining empty seats.
    const validation = validateStartGame(clients, playerCount);
    if (!validation.valid) {
      ws.send(
        JSON.stringify({
          type:    'error',
          message: validation.error,
          code:    validation.errorCode,
        }),
      );
      return;
    }

    // ── Build seat snapshot from live roomClients map ──────────────────────────
    const occupiedSeats = buildOccupiedSeats(clients, playerCount);

    // ── Detect empty seats and auto-fill with bots (gameInitService) ──────────
    // buildGameSeats() calls detectEmptySeats() + buildBotSeats() internally,
    // then merges and sorts the final seat array. emptySlots is logged for
    // diagnostics; allSeats and botSeats drive the broadcast and createGame.
    const { allSeats, botSeats, emptySlots } = buildGameSeats(playerCount, occupiedSeats);
    const bots = botSeats; // alias kept for the botsAdded broadcast field

    if (emptySlots.length > 0) {
      console.log(
        `[RoomWS] handleStartGame: ${emptySlots.length} empty seat(s) detected in room ` +
        `${roomCode} — filling with bots at indices: ${emptySlots.join(', ')}`
      );
    }

    // ── Cancel any active lobby fill timer ────────────────────────────────────
    // Safe to call even if no timer is active (cancelLobbyTimer is idempotent).
    try {
      cancelLobbyTimer(roomCode);
    } catch (err) {
      console.error('[RoomWS] handleStartGame: cancelLobbyTimer error (non-fatal):', err);
    }

    let claimed;
    try {
      const column = clients.get(ctx.userId)?.isGuest ? 'host_guest_id' : 'host_user_id';
      claimed = await _claimRoomStart(getSupabase(), roomCode, 'waiting', column, ctx.userId);
      if (!claimed) {
        ws.send(JSON.stringify({ type: 'error', code: 'ROOM_NOT_WAITING', message: 'Room or host changed before the game could start.' }));
        return;
      }
    } catch (err) {
      ws.send(JSON.stringify({ type: 'error', message: 'Failed to start game. Please try again.' }));
      return;
    }

    // ── Create in-memory game state ─────────────────────────────────────────────
    let gameState = null;
    try {
      const gameServer = _getGameServer();
      queueTableVoice(allSeats, roomCode);
      gameState = gameServer.createGame({
        roomCode,
        roomId,
        variant,
        playerCount,
        memoryHintsEnabled: claimed.memory_hints_enabled,
        spectatorUrl: dbRoom?.spectator_token
          ? `/game/${roomCode}?spectatorToken=${encodeURIComponent(dbRoom.spectator_token)}`
          : undefined,
        seats: allSeats,
      });
    } catch (err) {
      await _releaseFailedStart(getSupabase(), roomCode);
      console.error('[RoomWS] handleStartGame: createGame failed for room', roomCode, ':', err);
      ws.send(JSON.stringify({ type: 'error', message: 'Failed to initialise game. Please try again.' }));
      return;
    }

    // ── Broadcast 'lobby-starting' to ALL clients (players AND spectators) ──────
    // This event triggers navigation to /game/<roomCode> in all connected
    // browsers, including any spectators watching the lobby.
    broadcast(roomCode, {
      type:      'lobby-starting',
      roomCode,
      seats:     allSeats.map(toPublicSeat),
      botsAdded: bots.map((b) => b.playerId),
    });

    // ── Persist game state asynchronously ──────────────────────────────────────
    // Runs after the broadcast so clients start navigating immediately.
    // persistGameState sets the final room status to 'in_progress' in Supabase
    // and stores the game_state JSON snapshot for crash recovery.
    if (gameState) {
      process.nextTick(async () => {
        try {
          const supabase = getSupabase();
          await persistGameState(gameState, supabase);
          console.log(`[RoomWS] Game state persisted for room ${roomCode}`);
        } catch (err) {
          console.error('[RoomWS] handleStartGame: persistGameState failed for room', roomCode, ':', err);
        }
      });

      // ── Schedule first bot turn if opening player is a bot ──────────────────
      // The delay gives clients 3 s to connect to /ws/game/<CODE> before the
      // bot fires — matching the timing used in wsServer._handleGameStart.
      const firstPlayer = gameState.players.find(
        (p) => p.playerId === gameState.currentTurnPlayerId,
      );
      if (firstPlayer && firstPlayer.isBot) {
        setTimeout(() => {
          try {
            const gameServer = _getGameServer();
            gameServer.scheduleBotTurnIfNeeded(gameState);
          } catch (err) {
            console.error('[RoomWS] handleStartGame: scheduleBotTurn error:', err);
          }
        }, 3000);
      }
    }
  } finally {
    // Always release the idempotency lock so a retry is possible if needed.
    _startingRooms.delete(roomCode);
  }
}

// ---------------------------------------------------------------------------
// Matchmaking auto-start
// ---------------------------------------------------------------------------

/**
 * Auto-start a matchmaking room without requiring a host action.
 *
 * Functionally identical to handleStartGame but skips the host-authorization
 * check. Called automatically either when all matched players join or when
 * the 30-second fill timer fires.
 *
 * @param {string} roomCode
 * @param {Map<string, Object>} clients
 * @param {number} playerCount
 */
async function handleAutoStartMatchmaking(roomCode, clients, playerCount) {
  if (_startingRooms.has(roomCode)) return;
  _startingRooms.add(roomCode);
  try {
    await _startMatchmaking(roomCode, clients, playerCount);
  } finally {
    _startingRooms.delete(roomCode);
  }
}

async function _startMatchmaking(roomCode, clients, playerCount) {
  console.log(`[RoomWS] handleAutoStartMatchmaking: starting room ${roomCode} (${clients.size}/${playerCount} players).`);

  // ── Fetch full room metadata from Supabase ──────────────────────────────
  const dbRoom = await fetchRoomMetaFull(roomCode);
  if (!dbRoom) {
    console.error(`[RoomWS] handleAutoStartMatchmaking: room ${roomCode} not found in DB.`);
    return;
  }

  if (dbRoom.status !== 'waiting' && dbRoom.status !== 'starting') {
    // Room already started or cancelled — nothing to do.
    console.log(`[RoomWS] handleAutoStartMatchmaking: room ${roomCode} is already '${dbRoom.status}' — skipping.`);
    return;
  }

  const count   = dbRoom.player_count || playerCount;
  const variant = dbRoom.card_removal_variant || 'remove_7s';
  const roomId  = dbRoom.id;

  // ── Build seat snapshot from current live clients ────────────────────────
  const occupiedSeats = buildOccupiedSeats(clients, count);

  // ── Detect empty seats and auto-fill with bots (gameInitService) ─────────
  // buildGameSeats() runs detectEmptySeats() + buildBotSeats() and returns
  // the merged, sorted seat array ready for createGame().
  const { allSeats, botSeats, emptySlots } = buildGameSeats(count, occupiedSeats);
  const bots = botSeats; // alias kept for the botsAdded broadcast field

  if (emptySlots.length > 0) {
    console.log(
      `[RoomWS] handleAutoStartMatchmaking: ${emptySlots.length} empty seat(s) detected ` +
      `in matchmaking room ${roomCode} — filling with bots at indices: ${emptySlots.join(', ')}`
    );
  }

  // ── Create in-memory game state ──────────────────────────────────────────
  let gameState = null;
  try {
    const gameServer = _getGameServer();
    queueTableVoice(allSeats, roomCode);
    gameState = gameServer.createGame({
      roomCode,
      roomId,
      variant,
      playerCount: count,
      spectatorUrl: dbRoom?.spectator_token
        ? `/game/${roomCode}?spectatorToken=${encodeURIComponent(dbRoom.spectator_token)}`
        : undefined,
      seats: allSeats,
    });
  } catch (err) {
    console.error('[RoomWS] handleAutoStartMatchmaking: createGame failed for room', roomCode, ':', err);
    // Broadcast an error to all clients so they can retry or navigate home
    broadcast(roomCode, { type: 'error', message: 'Failed to initialise game. Please try again.' });
    return;
  }

  // ── Update Supabase room status to 'starting' ────────────────────────────
  try {
    const supabase = getSupabase();
    await supabase.from('rooms').update({ status: 'starting' }).eq('code', roomCode);
  } catch (err) {
    console.error('[RoomWS] handleAutoStartMatchmaking: Supabase status update failed for room', roomCode, ':', err);
    broadcast(roomCode, { type: 'error', message: 'Failed to start game. Please try again.' });
    return;
  }

  // ── Broadcast 'lobby-starting' to all connected clients ─────────────────
  broadcast(roomCode, {
    type:          'lobby-starting',
    roomCode,
    seats:         allSeats.map(toPublicSeat),
    botsAdded:     bots.map((b) => b.playerId),
    isMatchmaking: true,
  });

  // ── Update live games store: game is now in_progress ────────────────────
  liveGamesStore.updateGame(roomCode, {
    status:         'in_progress',
    startedAt:      Date.now(),
    currentPlayers: allSeats.length,
  });

  // ── Persist game state asynchronously ───────────────────────────────────
  if (gameState) {
    process.nextTick(async () => {
      try {
        const supabase = getSupabase();
        await persistGameState(gameState, supabase);
        console.log(`[RoomWS] Matchmaking game state persisted for room ${roomCode}`);
      } catch (err) {
        console.error('[RoomWS] handleAutoStartMatchmaking: persistGameState failed for room', roomCode, ':', err);
      }
    });

    // Schedule first bot turn if the opening player is a bot.
    const firstPlayer = gameState.players.find(
      (p) => p.playerId === gameState.currentTurnPlayerId,
    );
    if (firstPlayer && firstPlayer.isBot) {
      setTimeout(() => {
        try {
          const gameServer = _getGameServer();
          gameServer.scheduleBotTurnIfNeeded(gameState);
        } catch (err) {
          console.error('[RoomWS] handleAutoStartMatchmaking: scheduleBotTurn error:', err);
        }
      }, 3000);
    }
  }
}

// ---------------------------------------------------------------------------
// Rematch bot-fill timer
// ---------------------------------------------------------------------------

/**
 * Start the 30-second window for rematch players to reconnect to the room lobby.
 *
 * Called by gameSocketServer.handleRematchVote immediately after broadcasting
 * `rematch_start`. If all original human players reconnect before the window
 * expires the timer is cancelled and _executeRematchBotFill() runs immediately
 * via process.nextTick. Otherwise it fires after REMATCH_BOT_FILL_TIMEOUT_MS
 * and absent slots are replaced by bots.
 *
 * The pending rematch settings (players, variant, playerCount)
 * MUST already be stored in pendingRematchStore before calling this function.
 *
 * @param {string} roomCode
 */
function startRematchBotFillTimer(roomCode) {
  const code = roomCode.toUpperCase();

  // Cancel any lingering timer from a previous rematch cycle.
  cancelRematchBotFillTimer(code);

  const pending = getPendingRematch(code);
  if (!pending) {
    console.warn('[RoomWS] startRematchBotFillTimer: no pending rematch settings for room', code);
    return;
  }

  const humanPlayers = pending.players.filter((p) => !p.isBot);
  const clients      = getRoomClientMap(code);

  // ── All-bot game: no humans to wait for → start immediately ──────────────
  if (humanPlayers.length === 0) {
    console.log(
      `[RoomWS] Rematch room ${code}: all-bot roster — starting immediately (no humans to wait for).`
    );
    process.nextTick(() => {
      _executeRematchBotFill(code).catch((err) => {
        console.error('[RoomWS] _executeRematchBotFill (all-bot) error for room', code, ':', err);
      });
    });
    return;
  }

  // ── Fast path: all human players already in the lobby ────────────────────
  const connectedCount = Array.from(clients.keys()).filter((uid) =>
    humanPlayers.some((hp) => hp.playerId === uid)
  ).length;

  if (connectedCount >= humanPlayers.length) {
    console.log(
      `[RoomWS] Rematch room ${code}: all ${humanPlayers.length} human(s) already present — ` +
      `starting immediately.`
    );
    process.nextTick(() => {
      _executeRematchBotFill(code).catch((err) => {
        console.error('[RoomWS] _executeRematchBotFill (immediate) error for room', code, ':', err);
      });
    });
    return;
  }

  // ── Normal path: start 30-second wait ────────────────────────────────────
  console.log(
    `[RoomWS] Rematch room ${code}: starting ${REMATCH_BOT_FILL_TIMEOUT_MS / 1000}s bot-fill ` +
    `window (${connectedCount}/${humanPlayers.length} human(s) present).`
  );

  const handle = setTimeout(() => {
    _rematchBotFillTimers.delete(code);
    const currentClients = getRoomClientMap(code);
    _executeRematchBotFill(code, currentClients).catch((err) => {
      console.error('[RoomWS] _executeRematchBotFill (timer) error for room', code, ':', err);
    });
  }, REMATCH_BOT_FILL_TIMEOUT_MS);

  if (handle.unref) handle.unref();
  _rematchBotFillTimers.set(code, handle);
}

/**
 * Cancel the rematch bot-fill timer for a room (if one is pending).
 * Leaves the pendingRematchStore entry intact — the caller is responsible for
 * clearing that once the game has started (or if the rematch is abandoned).
 *
 * @param {string} roomCode
 */
function cancelRematchBotFillTimer(roomCode) {
  const code   = roomCode.toUpperCase();
  const handle = _rematchBotFillTimers.get(code);
  if (handle) {
    clearTimeout(handle);
    _rematchBotFillTimers.delete(code);
  }
}

/**
 * Execute the rematch bot-fill: check which original human players have
 * reconnected to the room lobby, fill absent slots with bots, and start the
 * new game.
 *
 * Bot difficulty is "inherited" from the previous game — since all bots
 * currently use the same default behaviour this is a no-op today, but the
 * architecture is designed so that a `difficulty` field on each bot seat can
 * be propagated here once difficulty tiers are introduced.
 *
 * @param {string} roomCode
 * @param {Map<string, Object>} [clientsOverride] - Optional clients Map (defaults to live roomClients).
 * @returns {Promise<void>}
 */
async function _executeRematchBotFill(roomCode, clientsOverride) {
  const code = roomCode.toUpperCase();

  // ── Guard: check pending rematch metadata exists ──────────────────────────
  const pending = getPendingRematch(code);
  if (!pending) {
    console.log(`[RoomWS] _executeRematchBotFill: no pending rematch for room ${code} — skipping.`);
    return;
  }

  const { players: originalPlayers, variant, playerCount } = pending;

  // ── Fetch room metadata (id, current status) from Supabase ───────────────
  const dbRoom = await fetchRoomMetaFull(code);
  if (!dbRoom) {
    console.error(`[RoomWS] _executeRematchBotFill: room ${code} not found in DB.`);
    clearPendingRematch(code);
    return;
  }

  // Guard against double-starts (e.g. if createGame was somehow called twice).
  if (dbRoom.status !== 'waiting') {
    console.log(
      `[RoomWS] _executeRematchBotFill: room ${code} is already '${dbRoom.status}' — skipping.`
    );
    clearPendingRematch(code);
    return;
  }

  // Idempotency: prevent re-entry if the room is already in the starting set.
  if (_startingRooms.has(code)) {
    console.log(`[RoomWS] _executeRematchBotFill: room ${code} already starting — skipping.`);
    return;
  }
  _startingRooms.add(code);

  try {
    const roomId  = dbRoom.id;
    const clients = clientsOverride != null ? clientsOverride : getRoomClientMap(code);

    // ── Build occupied-seats Map from reconnected human players ───────────────
    // Only include clients that were part of the original game (by playerId).
    // Bot slots from the previous game are left unoccupied so the bot filler
    // can regenerate them with fresh IDs (same or different bot names).
    const originalHumanIds = new Set(
      originalPlayers.filter((p) => !p.isBot).map((p) => p.playerId)
    );

    const occupiedSeats = new Map();
    for (const [uid, clientEntry] of clients) {
      if (!originalHumanIds.has(uid)) continue; // Not part of the original game

      // Look up the player's original seat assignment (seatIndex + teamId).
      const prev = originalPlayers.find((p) => p.playerId === uid);
      if (!prev) continue;

      occupiedSeats.set(prev.seatIndex, {
        seatIndex:   prev.seatIndex,
        playerId:    uid,
        displayName: clientEntry.displayName,
        avatarId:    clientEntry.avatarId ?? null,
        teamId:      clientEntry.teamId ?? prev.teamId,
        isBot:       false,
        isGuest:     clientEntry.isGuest,
      });
    }

    // ── Fill absent slots with bots ───────────────────────────────────────────
    const { allSeats, botSeats, emptySlots } = buildGameSeats(playerCount, occupiedSeats);

    if (emptySlots.length > 0) {
      console.log(
        `[RoomWS] Rematch room ${code}: ${emptySlots.length} absent slot(s) ` +
        `filled with bots at indices: ${emptySlots.join(', ')}`
      );
    }

    let claimed;
    try {
      claimed = await _claimRoomStart(getSupabase(), code, 'waiting');
      if (!claimed) return;
    } catch (err) {
      console.error('[RoomWS] Failed to claim rematch:', err);
      broadcast(code, { type: 'error', message: 'The rematch could not start. The host can use Start game to try again.' });
      return;
    }

    // ── Create in-memory game state ────────────────────────────────────────────
    let gameState = null;
    try {
      const gameServer = _getGameServer();
      queueTableVoice(allSeats, code);
      gameState = gameServer.createGame({
        roomCode:    code,
        roomId,
        variant,
        playerCount,
        memoryHintsEnabled: claimed.memory_hints_enabled,
        spectatorUrl: dbRoom.spectator_token
          ? `/game/${code}?spectatorToken=${encodeURIComponent(dbRoom.spectator_token)}`
          : undefined,
        seats: allSeats,
      });
    } catch (err) {
      await _releaseFailedStart(getSupabase(), code);
      console.error('[RoomWS] _executeRematchBotFill: createGame failed for room', code, ':', err);
      broadcast(code, { type: 'error', message: 'Failed to start rematch. Please try again.' });
      return;
    }

    // ── Update Supabase room status to 'in_progress' ──────────────────────────
    try {
      const supabase = getSupabase();
      await supabase.from('rooms').update({ status: 'in_progress' }).eq('code', code);
    } catch (err) {
      console.error(
        '[RoomWS] _executeRematchBotFill: Supabase status update failed for room', code, ':', err
      );
      // Non-fatal — continue so the in-memory game starts even if the DB update fails.
    }

    // ── Broadcast lobby-starting to all connected clients ─────────────────────
    broadcast(code, {
      type:      'lobby-starting',
      roomCode:  code,
      seats:     allSeats.map(toPublicSeat),
      botsAdded: botSeats.map((b) => b.playerId),
      isRematch: true,
    });

    console.log(
      `[RoomWS] Rematch room ${code}: new game started — ` +
      `${allSeats.length} seats (${botSeats.length} bot(s)), variant=${variant}`
    );

    // ── Persist game state asynchronously ─────────────────────────────────────
    if (gameState) {
      process.nextTick(async () => {
        try {
          const supabase = getSupabase();
          await persistGameState(gameState, supabase);
          console.log(`[RoomWS] Rematch game state persisted for room ${code}`);
        } catch (err) {
          console.error('[RoomWS] _executeRematchBotFill: persistGameState failed for room', code, ':', err);
        }
      });

      // ── Schedule first bot turn if opening player is a bot ────────────────
      const firstPlayer = gameState.players.find(
        (p) => p.playerId === gameState.currentTurnPlayerId
      );
      if (firstPlayer && firstPlayer.isBot) {
        setTimeout(() => {
          try {
            const gameServer = _getGameServer();
            gameServer.scheduleBotTurnIfNeeded(gameState);
          } catch (err) {
            console.error('[RoomWS] _executeRematchBotFill: scheduleBotTurn error:', err);
          }
        }, 3000);
      }
    }
  } finally {
    // Always clear idempotency guard and pending rematch (regardless of success/failure).
    // Clearing here ensures: (a) the next rematch cycle can run, and (b) stale pending
    // state doesn't interfere with subsequent room operations.
    _startingRooms.delete(code);
    clearPendingRematch(code);
  }
}

// ---------------------------------------------------------------------------
// WebSocket server factory
// ---------------------------------------------------------------------------

/**
 * Attach a room WebSocket server to the given HTTP server.
 *
 * Listens at path `/ws/room/<ROOMCODE>?token=<bearer>`.
 * Uses the `upgrade` event on the HTTP server for path-based routing so
 * dynamic room codes can be captured without pre-configuring paths.
 *
 * @param {import('http').Server} httpServer
 * @returns {WebSocketServer}
 */
function attachRoomSocketServer(httpServer) {
  const wss = new WebSocketServer({ noServer: true });

  // ── Heartbeat: once on connect, then on the interval ─────────────────────
  wss.on('connection', (ws) => ws.send(HEARTBEAT_PAYLOAD));
  const heartbeatTimer = setInterval(() => _broadcastHeartbeat(wss), HEARTBEAT_INTERVAL_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  wss.on('close', () => clearInterval(heartbeatTimer));

  // ── Route HTTP upgrade requests to this WS server ────────────────────────
  httpServer.on('upgrade', (req, socket, head) => {
    const parsed = url.parse(req.url || '', true);
    const match = parsed.pathname.match(/^\/ws\/room\/([A-Za-z0-9]{6})$/);

    if (!match) {
      // Not our path — let the next registered upgrade handler deal with it
      // (e.g. the legacy /ws lobby server). Do NOT destroy the socket here.
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  // ── Handle each WebSocket connection ─────────────────────────────────────
  wss.on('connection', async (ws, req) => {
    const parsed = url.parse(req.url || '', true);

    // Extract room code from URL path
    const match = parsed.pathname.match(/^\/ws\/room\/([A-Za-z0-9]{6})$/);
    const roomCode = match ? match[1].toUpperCase() : null;

    // Extract bearer token from query string
    const token =
      typeof parsed.query.token === 'string' ? parsed.query.token : null;

    // Extract optional role and spectator_token query params.
    // role=spectator → the client wants spectator-only access
    // spectator_token=<hex> → 32-char token proving private-room access
    const role           = typeof parsed.query.role === 'string' ? parsed.query.role : null;
    const spectatorToken = typeof parsed.query.spectator_token === 'string'
      ? parsed.query.spectator_token
      : null;
    const isSpectatorRequest = role === 'spectator';

    // ── Validate room code ──────────────────────────────────────────────────
    if (!roomCode || !/^[A-Z0-9]{6}$/.test(roomCode)) {
      closeWithNotice(ws, 4000, 'Invalid room code');
      return;
    }

    // ── Resolve identity from bearer token ─────────────────────────────────
    const userInfo = await resolveUserFromToken(token);
    if (!userInfo) {
      closeWithNotice(ws, 4001, 'Unauthorized');
      return;
    }

    const {
      userId,
      displayName,
      avatarId = null,
      isGuest,
      guestRecoveryKey = null,
    } = userInfo;

    // ── Verify room exists and is joinable ──────────────────────────────────
    // For spectator connections we also need the spectator_token from the DB
    // to validate private-room access, so use the extended fetch.
    pendingRoomLookups.set(ws, roomCode);
    const forgetLookup = () => pendingRoomLookups.delete(ws);
    ws.once('close', forgetLookup);
    let dbRoom;
    try {
      dbRoom = isSpectatorRequest
        ? await fetchRoomMetaWithToken(roomCode)
        : await fetchRoomMeta(roomCode);
    } finally {
      ws.off('close', forgetLookup);
      forgetLookup();
    }

    if (ws.readyState !== 1 /* OPEN */) return;
    if (!dbRoom) {
      closeWithNotice(ws, 4004, 'Room not found');
      return;
    }
    if (!JOINABLE_STATUSES.includes(dbRoom.status)) {
      closeWithNotice(ws, 4005, dbRoom.status === 'cancelled' ? 'Lobby closed' : 'Room not accepting connections');
      return;
    }

    // ── Store room metadata (playerCount + matchmaking flag) ────────────────
    if (!roomMeta.has(roomCode)) {
      roomMeta.set(roomCode, {
        playerCount:   dbRoom.player_count || 6,
        // Coerce undefined (rooms without column yet) to false.
        isMatchmaking: !!dbRoom.is_matchmaking,
      });
    }

    const meta = roomMeta.get(roomCode);
    const isMatchmakingRoom = !!(meta?.isMatchmaking);

    // ── ─────────────────────────────────────────────────────────────────────
    // SPECTATOR BRANCH
    // Stored in roomSpectators — never counted toward team or player-count
    // limits, never visible in room_players, cannot send game commands.
    // ── ─────────────────────────────────────────────────────────────────────
    if (isSpectatorRequest) {
      // Private rooms require the spectator_token to prevent uninvited viewers.
      // Matchmaking rooms are public, so no token is needed.
      if (!isMatchmakingRoom) {
        const storedToken = dbRoom.spectator_token || '';
        const providedToken = (spectatorToken || '').toUpperCase();
        if (!providedToken || providedToken !== storedToken.toUpperCase()) {
          closeWithNotice(ws, 4003, 'Invalid spectator token');
          return;
        }
      }

      // Register in the spectator map (separate from player clients).
      const spectators = getRoomSpectatorMap(roomCode);
      spectators.set(userId, { ws, userId, displayName, isGuest, role: 'spectator' });

      // Confirm spectator connection.
      ws.send(JSON.stringify({ type: 'connected', userId, role: 'spectator', memoryHintsEnabled: dbRoom.memory_hints_enabled ?? true }));

      // Send the current player list so spectators see who is already in the lobby.
      ws.send(JSON.stringify({
        type:          'room_players',
        players:       getRoomPlayers(roomCode),
        isMatchmaking: isMatchmakingRoom,
      }));

      // Spectator message handler: reject all commands.
      ws.on('message', () => {
        ws.send(JSON.stringify({
          type:    'error',
          code:    'SPECTATOR',
          message: 'Spectators cannot send commands to the lobby',
        }));
      });

      // Spectator disconnect handler.
      ws.on('close', () => {
        const specMap = roomSpectators.get(roomCode);
        // A second socket from the same spectator replaces the entry; the first one's close must leave it alone.
        if (specMap?.get(userId)?.ws === ws) {
          specMap.delete(userId);
          if (specMap.size === 0) {
            roomSpectators.delete(roomCode);
          }
        }
      });

      ws.on('error', (err) => {
        console.error(
          `[RoomWS] Spectator error for user="${userId}" room="${roomCode}": ${err.message}`,
        );
      });

      return; // Early return — spectator path is fully handled above.
    }

    // ── ─────────────────────────────────────────────────────────────────────
    // PLAYER BRANCH (normal join)
    // ── ─────────────────────────────────────────────────────────────────────

    if (isBlocked(roomCode, userId)) {
      closeWithNotice(ws, 4010, 'Kicked by host');
      return;
    }
    const clients = getRoomClientMap(roomCode);
    const playerCount = meta ? meta.playerCount : 6;
    const existingEntry = clients.get(userId);

    // ── Determine host status ───────────────────────────────────────────────
    // Matchmaking rooms have no designated host — all players are peers.
    // A reconnecting player keeps the crown the lobby gave them, even after a transfer the row may not reflect yet.
    let isHost;
    if (isMatchmakingRoom) {
      isHost = false;
    } else if (existingEntry) {
      isHost = existingEntry.isHost;
    } else {
      isHost = isRoomHost(dbRoom, userId) && !_hasConnectedHost(clients);
    }

    // ── Auto-assign team ────────────────────────────────────────────────────
    // Team assignment priority:
    // 1. Existing in-memory entry (reconnect / tab refresh) — preserves current teamId.
    // 2. Pending rematch entry — restores the player's team from the previous game.
    // 3. Auto-assign — for fresh joins with no prior context.
    let teamId;
    if (existingEntry) {
      teamId = existingEntry.teamId;
    } else {
      const pendingRematch = hasPendingRematch(roomCode) ? getPendingRematch(roomCode) : null;
      const rematchPlayer  = pendingRematch?.players?.find((p) => p.playerId === userId);
      teamId = rematchPlayer ? rematchPlayer.teamId : autoAssignTeam(clients, playerCount);
    }

    // ── Register client ─────────────────────────────────────────────────────
    // Second tab / fast reconnect: the stale socket must not remove this one on close.
    if (existingEntry && existingEntry.ws !== ws) closeWithNotice(existingEntry.ws, 4006, 'This room was opened in another tab or window');
    clients.set(userId, {
      ws,
      userId,
      displayName,
      avatarId: existingEntry?.avatarId ?? chooseLobbyAvatar(avatarId, clients.values()),
      isGuest,
      isHost,
      teamId,
      ...(guestRecoveryKey ? { guestRecoveryKey } : {}),
    });
    console.log(`[RoomWS] join room=${roomCode} user=${userId} players=${clients.size}`);

    // ── Cancel any pending host-transfer timer for this room ─────────────────
    if (!isMatchmakingRoom && hostTransferTimers.has(roomCode) && _hasConnectedHost(clients)) {
      _cancelHostTransferTimer(roomCode);
      broadcast(roomCode, { type: 'host_reconnected', roomCode });
    }

    // ── Confirm connection to the joining client ────────────────────────────
    ws.send(JSON.stringify({ type: 'connected', userId, memoryHintsEnabled: dbRoom.memory_hints_enabled ?? true }));

    // ── Broadcast updated player list to ALL clients (players + spectators) ──
    broadcast(roomCode, {
      type:          'room_players',
      players:       getRoomPlayers(roomCode),
      isMatchmaking: isMatchmakingRoom,
    });

    // A restart drops every socket without a close, so a lobby can come back with no host and no timer.
    if (!isMatchmakingRoom && !_hasConnectedHost(clients)) {
      _startHostTransferTimer(roomCode, storedHostId(dbRoom), Boolean(dbRoom.host_guest_id));
    }

    // ── Notify rematch gathering countdown ─────────────────────
    // If a 30-second post-rematch gathering countdown is active for this room,
    // notify the game server that this player has rejoined so the countdown
    // state is updated and re-broadcast to all game-socket connections.
    try {
      const gameServer = _getGameServer();
      if (gameServer && typeof gameServer.notifyRematchPlayerJoined === 'function') {
        gameServer.notifyRematchPlayerJoined(roomCode, userId);
      }
    } catch (err) {
      // Non-fatal — gathering timer is best-effort
      console.warn(`[RoomWS] notifyRematchPlayerJoined error for room ${roomCode}:`, err.message);
    }

    // ── Update live games store with current connected player count ──────────
    if (isMatchmakingRoom && liveGamesStore.get(roomCode)) {
      liveGamesStore.updateGame(roomCode, { currentPlayers: clients.size });
    }

    // ── Matchmaking-room auto-start logic ────────────────────────────────────
    // For matchmaking rooms, the game starts automatically:
    // (a) Immediately when all matched players have connected.
    // (b) After MATCHMAKING_LOBBY_TIMEOUT_MS (30 s) for late players —
    // empty seats are filled with bots.
    if (isMatchmakingRoom && !matchmakingTimers.has(roomCode + ':started')) {
      if (clients.size >= playerCount) {
        // All seats filled — cancel any fill timer and start immediately.
        console.log(
          `[RoomWS] Matchmaking room ${roomCode}: all ${playerCount} players joined — auto-starting.`
        );
        const timer = matchmakingTimers.get(roomCode);
        if (timer) { clearTimeout(timer); matchmakingTimers.delete(roomCode); }
        matchmakingTimers.set(roomCode + ':started', true);
        process.nextTick(() => {
          handleAutoStartMatchmaking(roomCode, clients, playerCount).catch((err) => {
            console.error('[RoomWS] Auto-start error for room', roomCode, ':', err);
          });
        });
      } else if (!matchmakingTimers.has(roomCode)) {
        // First player joined — start the 30-second fill timer.
        console.log(
          `[RoomWS] Matchmaking room ${roomCode}: starting ${MATCHMAKING_LOBBY_TIMEOUT_MS / 1000}s fill timer.`
        );
        const handle = setTimeout(() => {
          matchmakingTimers.delete(roomCode);
          if (matchmakingTimers.has(roomCode + ':started')) return;
          matchmakingTimers.set(roomCode + ':started', true);
          handleAutoStartMatchmaking(roomCode, clients, playerCount).catch((err) => {
            console.error('[RoomWS] Auto-start timer error for room', roomCode, ':', err);
          });
        }, MATCHMAKING_LOBBY_TIMEOUT_MS);
        if (handle.unref) handle.unref();
        matchmakingTimers.set(roomCode, handle);
      }
    }

    // ── Rematch early-start check ────────────────────────────────
    // If a rematch bot-fill timer is pending and ALL original human players
    // have now reconnected, cancel the timer and start the game immediately
    // rather than waiting for the full 30-second window to expire.
    if (_rematchBotFillTimers.has(roomCode)) {
      const rematchPending = getPendingRematch(roomCode);
      if (rematchPending) {
        const humanPlayers   = rematchPending.players.filter((p) => !p.isBot);
        const connectedCount = Array.from(clients.keys()).filter((uid) =>
          humanPlayers.some((hp) => hp.playerId === uid)
        ).length;

        if (humanPlayers.length > 0 && connectedCount >= humanPlayers.length) {
          console.log(
            `[RoomWS] Rematch room ${roomCode}: all ${humanPlayers.length} human(s) reconnected — ` +
            `starting early.`
          );
          cancelRematchBotFillTimer(roomCode);
          // Capture the current clients snapshot for the bot-fill call.
          const earlyClients = clients;
          process.nextTick(() => {
            _executeRematchBotFill(roomCode, earlyClients).catch((err) => {
              console.error(
                '[RoomWS] _executeRematchBotFill (early reconnect) error for room', roomCode, ':', err
              );
            });
          });
        }
      }
    }

    // ── Message handler ─────────────────────────────────────────────────────
    ws.on('message', (data) => {
      // ── Per-connection rate limiting ──────────────────────────────────────
      const rlResult = rateLimiter.check(ws);
      if (rlResult === 'disconnect') {
        console.warn(`[RoomWS] Rate limit disconnect: user=${userId} room=${roomCode}`);
        closeWithNotice(ws, rateLimiter.RATE_LIMIT_CLOSE_CODE, 'Rate limit exceeded');
        return;
      }
      if (rlResult === 'limited') {
        ws.send(rateLimiter.RATE_LIMITED_PAYLOAD);
        return;
      }

      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return; // Ignore malformed JSON
      }

      if (!message || typeof message.type !== 'string') return;

      if (clients.get(userId)?.ws !== ws) return;

      // Read isHost dynamically so host transfers (which mutate the in-memory
      // entry) are honoured without requiring a reconnect.
      const liveIsHost = clients.get(userId)?.isHost ?? false;

      if (message.type === 'kick_player') {
        // Kick is not allowed in matchmaking rooms (no host).
        if (isMatchmakingRoom) {
          ws.send(JSON.stringify({ type: 'error', message: 'Kick is not allowed in matchmaking rooms' }));
          return;
        }
        handleKickPlayer(
          { ws, userId, displayName, isHost: liveIsHost, roomCode, clients },
          message,
        );
      } else if (message.type === 'change_team') {
        handleChangeTeam({ ws, userId, roomCode, clients }, message);
      } else if (message.type === 'set_memory_hints') {
        if (!liveIsHost || isMatchmakingRoom || typeof message.enabled !== 'boolean') {
          ws.send(JSON.stringify({ type: 'error', message: 'Only the host can set memory hints in a private lobby.' }));
          return;
        }
        void _setMemoryHints(ws, roomCode, userId, isGuest, message.enabled);
      } else if (message.type === 'set_avatar') {
        handleSetAvatar({ ws, userId, roomCode, clients }, message);
      } else if (message.type === 'reassign_team') {
        // Host-driven reassignment only allowed in private rooms.
        if (isMatchmakingRoom) {
          ws.send(JSON.stringify({ type: 'error', message: 'Team reassignment is not allowed in matchmaking rooms' }));
          return;
        }
        handleReassignTeam({ ws, userId, isHost: liveIsHost, roomCode, clients }, message);
      } else if (message.type === 'start_game') {
        // Manual start_game only allowed for private room hosts.
        if (isMatchmakingRoom) {
          ws.send(JSON.stringify({ type: 'error', message: 'Matchmaking rooms start automatically' }));
          return;
        }
        handleStartGame({ ws, userId, isHost: liveIsHost, roomCode, clients });
      }
    });

    // ── Disconnect handler ──────────────────────────────────────────────────
    ws.on('close', () => {
      rateLimiter.cleanup(ws);

      // Capture host status from in-memory entry before deleting it so that the
      // host-transfer timer can be started even if liveIsHost is false at this
      // moment due to a prior transfer.
      // A replaced or kicked socket can close long after the lobby emptied and was rebuilt; only the entry's own socket cleans up.
      const entry = clients.get(userId);
      if (!entry || entry.ws !== ws) return;
      const wasHost = entry.isHost;
      if (!isMatchmakingRoom) _rememberDeparture(userId, roomCode);

      clients.delete(userId);
      console.log(`[RoomWS] leave room=${roomCode} user=${userId} players=${clients.size}`);

      if (clients.size > 0) {
        broadcast(roomCode, {
          type:          'room_players',
          players:       getRoomPlayers(roomCode),
          isMatchmaking: isMatchmakingRoom,
        });

        // If the disconnected player was the host (private room only), start
        // a grace-period timer so that a reconnect within the window cancels
        // the transfer. Matchmaking rooms have no host concept.
        if (wasHost && !isMatchmakingRoom) {
          _startHostTransferTimer(roomCode, userId, entry.isGuest);
        }
      } else {
        // Clean up empty entries and any pending timers.
        // Cancel any pending host-transfer timer for this room.
        _cancelHostTransferTimer(roomCode);

        // Only clean up roomMeta if there are also no spectators left, so
        // spectators can still receive messages if the last player disconnects.
        roomClients.delete(roomCode);
        if (!roomSpectators.has(roomCode) || roomSpectators.get(roomCode).size === 0) {
          roomMeta.delete(roomCode);
        }
        const timer = matchmakingTimers.get(roomCode);
        if (timer) { clearTimeout(timer); matchmakingTimers.delete(roomCode); }
        matchmakingTimers.delete(roomCode + ':started');
      }
    });

    ws.on('error', (err) => {
      console.error(
        `[RoomWS] Error for user="${userId}" room="${roomCode}": ${err.message}`,
      );
    });
  });

  return wss;
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Clear all in-memory room state (players AND spectators).
 * Used in tests to reset state between cases.
 */
function _resetRoomState() {
  for (const timer of _closureChecks.values()) clearTimeout(timer);
  _closureChecks.clear();
  for (const { timer } of departedLobbies.values()) clearTimeout(timer);
  departedLobbies.clear();
  roomClients.clear();
  roomSpectators.clear();
  roomMeta.clear();
  matchmakingTimers.clear();
  // Cancel and clear any pending host-disconnect timers (module-level and local map).
  _clearAllHostDisconnectTimers();
  hostTransferTimers.clear();
  // Cancel and clear any pending rematch bot-fill timers.
  for (const handle of _rematchBotFillTimers.values()) {
    clearTimeout(handle);
  }
  _rematchBotFillTimers.clear();
  // Reset injected game server so tests get a fresh mock on each require cycle.
  _gameSocketServer = null;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

async function reconcileLobbyClosure(code) {
  try {
    const { data, error } = await getSupabase().from('rooms')
      .select('status, is_matchmaking, host_guest_id, host_user_id').eq('code', code).maybeSingle();
    if (error) throw error;
    if (data?.status === 'cancelled' && data.is_matchmaking === false) {
      closeCancelledLobby(code);
      return data;
    }
  } catch {
    // Guests may still be displaying the lobby after the host dismisses the failed request.
    const observed = roomClients.get(code)?.size || roomSpectators.get(code)?.size
      || Array.from(pendingRoomLookups.values()).includes(code);
    if (observed && !_closureChecks.has(code)) {
      const timer = setTimeout(() => {
        _closureChecks.delete(code);
        void reconcileLobbyClosure(code);
      }, HEARTBEAT_INTERVAL_MS);
      timer.unref?.();
      _closureChecks.set(code, timer);
    }
  }
  return null;
}

function closeCancelledLobby(code) {
  clearTimeout(_closureChecks.get(code));
  _closureChecks.delete(code);
  for (const [ws, roomCode] of pendingRoomLookups) {
    if (roomCode === code) closeWithNotice(ws, 4005, 'Lobby closed');
  }
  cancelRematchBotFillTimer(code);
  clearPendingRematch(code);
  _getGameServer()._cancelRematchGathering?.(code);
  clearBlocklistRoom(code);
  _cancelHostTransferTimer(code);
  for (const connections of [roomClients.get(code), roomSpectators.get(code)]) {
    for (const entry of connections?.values() ?? []) {
      closeWithNotice(entry.ws, 4005, 'Lobby closed');
    }
    connections?.clear();
  }
  roomClients.delete(code);
  roomSpectators.delete(code);
  roomMeta.delete(code);
}

module.exports = {
  reconcileLobbyClosure,
  closeCancelledLobby,
  attachRoomSocketServer,
  recentlyLeftLobby,

  // Exported for unit testing:
  roomClients,
  roomSpectators,
  roomMeta,
  matchmakingTimers,
  MATCHMAKING_LOBBY_TIMEOUT_MS,
  hostTransferTimers,
  HOST_RECONNECT_WINDOW_MS,
  getRoomPlayers,
  broadcast,
  broadcastToSpectators,
  handleKickPlayer,
  handleChangeTeam,
  handleSetAvatar,
  handleReassignTeam,
  handleStartGame,
  handleAutoStartMatchmaking,
  buildOccupiedSeats,
  validateStartGame,
  buildSeatsFromClients,
  autoAssignTeam,
  resolveUserFromToken,
  fetchRoomMetaWithToken,
  _setSupabaseClientFactory,
  _setGameServer,
  _startingRooms,
  _resetRoomState,
  // Host transfer helpers (exported for unit testing):
  _startHostTransferTimer,
  _cancelHostTransferTimer,
  _executeHostTransfer,
  // Rematch bot-fill timer (exported for unit testing and gameSocketServer):
  startRematchBotFillTimer,
  cancelRematchBotFillTimer,
  _executeRematchBotFill,
  _rematchBotFillTimers,
  REMATCH_BOT_FILL_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  _broadcastHeartbeat,
};
