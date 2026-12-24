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
 * { type: 'connected', userId: string, blockedPlayerIds: string[] }
 * Sent immediately after a valid connection is established.
 * `blockedPlayerIds` holds everyone this player blocked.
 *
 * { type: 'blocked_players', blockedPlayerIds: string[] }
 * Sent to one player when their blocks change. It replaces the list from `connected`.
 *
 * { type: 'room_players', players: RoomPlayer[], reconnecting: RoomPlayer[] }
 * Broadcast to ALL clients in the room whenever the player list or
 * team assignments change (join, leave, kick, change_team).
 * `reconnecting` lists players whose connection dropped and whose seat is still held.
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
 * { type: 'leave' }
 * Sent just before the player goes back to Home, so their seat is not held.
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
 * 4007 — Game already started
 * 4009 — Room is full
 * 4011 — Game completed
 * 4012 — Game abandoned
 * 4013 - Guest seat moved to the signed-in tab
 * 4015 - Age and rules answer needed, or under 13
 * 4016 - Suspended
 * 4500 — Temporary admission failure
 * 4010 — Kicked by host
 */

const { ownsRewardAvatar, isRewardAvatar } = require('../services/rewards');
const { chooseLobbyAvatar } = require('../lobby/availableAvatar');
const { once } = require('node:events');
const { readForSocket } = require('./socketRead');
const { resolveSocketIdentity } = require('../sessions/socketIdentity');
const { attachSocketRoute } = require('./socketRoute');
const url = require('url');
const ROOM_SOCKET_PATH = /^\/ws\/room\/([A-Za-z0-9]{6})$/;
const { getGuestSession, updateGuestAvatar, VALID_AVATAR_IDS } = require('../sessions/guestSessionStore');
const { blockPlayer, isBlocked, clearRoom: clearBlocklistRoom } = require('../rooms/roomBlocklist');
const rateLimiter = require('./rateLimiter');
const { closeWithNotice, rejectSpectatorConnection } = require('./closeWs');
const { buildGameSeats, toPublicSeat } = require('../game/gameInitService');
const { hasEnoughVoicePlayers } = require('../lib/voicePlayers');
const { getSupabaseClient } = require('../db/supabase');
const { readRoomWithStartRecovery, _startingRooms, _releaseFailedStart, _claimRoomStart, isRoomHost, hostColumns, storedHostId } = require('../rooms/roomHost');
const { getGame } = require('../game/gameStore');
const { BOT_DIFFICULTIES } = require('../game/gameState');
const { withRoomVoiceColumn } = require('../rooms/roomVoiceColumn');
const live = require('../safety/live');
const { SafetyUnavailableError, addMissingBlocks, allowedName, getPolicy, loadBlockers, loadPolicies } = require('../safety/policy');
const { recordRoomPlayers } = require('../safety/records');
const { closeRefused, newSeatRefusal } = require('../safety/requireSeat');
const { viewFor } = require('../safety/views');
const {
  HOST_RECONNECT_WINDOW_MS,
  startHostDisconnectTimer,
  cancelHostDisconnectTimer,
  _clearAllTimers: _clearAllHostDisconnectTimers,
} = require('./hostDisconnectTimer');
const {
  getPendingRematch,
  clearPendingRematch,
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
 */
const roomClients = new Map();

/**
 * Map<roomCode, { playerCount: number, roomId: string }>
 * Stores room metadata fetched from DB on first join.
 */
const roomMeta = new Map();

/**
 * Map<roomCode, { previousHostId: string|null }>
 * Tracks pending host-transfer windows in private rooms. An entry exists while
 * no connected player is flagged host; it is removed when a flagged host joins
 * (or when the timer fires and host authority is transferred to the next player).
 *
 * NOTE: The actual timer/tick machinery is managed by hostDisconnectTimer.js.
 */
const hostTransferTimers = new Map();
const _hostSignIns = new Map();

/**
 * Map<roomCode, ReturnType<typeof setTimeout>>
 *
 * Rematch bot-fill timers.
 *
 * Started by startRematchBotFillTimer() immediately after a rematch is agreed
 * (rematch_start broadcast). Fires after REMATCH_BOT_FILL_TIMEOUT_MS (30 s)
 * if not all original human players have rejoined the room lobby. On expiry,
 * _executeRematchBotFill() starts the game with the original human seats.
 *
 * Cancelled by cancelRematchBotFillTimer() if all original humans reconnect
 * before the window expires (in that case _executeRematchBotFill is invoked
 * immediately via process.nextTick).
 */
const _rematchBotFillTimers = new Map();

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

const departedLobbies = new Map();

/** The connected players, then those whose connection dropped and whose seat is still held. */
function seatedPlayers(roomCode, clients = roomClients.get(roomCode)) {
  const seats = new Map(clients);
  for (const [userId, departure] of departedLobbies.get(roomCode) ?? []) {
    if (!seats.has(userId) && departure.reservedUntil > Date.now() && !isBlocked(roomCode, userId)) {
      seats.set(userId, departure);
    }
  }
  return seats;
}

function _occupiedLobbySeats(roomCode, clients) {
  const seats = seatedPlayers(roomCode, clients);
  for (const player of getPendingRematch(roomCode)?.players ?? []) {
    if (!player.isBot && !seats.has(player.playerId) && !isBlocked(roomCode, player.playerId)) {
      seats.set(player.playerId, player);
    }
  }
  return seats;
}

function isLobbyFullFor(roomCode, playerCount, userId, occupied = _occupiedLobbySeats(roomCode)) {
  const clients = roomClients.get(roomCode);
  if (clients?.size >= playerCount) return !clients.has(userId);
  return occupied.size >= playerCount && !occupied.has(userId);
}

function _hasConnectedHost(clients) {
  for (const entry of clients.values()) {
    if (entry.isHost) return true;
  }
  return false;
}

function _seatedHost(clients, playerId) {
  const entry = clients?.get(playerId);
  return entry?.isHost && entry.ws?.readyState === 1 ? entry : null;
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

function _forgetDeparture(roomCode, userId) {
  const departures = departedLobbies.get(roomCode);
  const departure = departures?.get(userId);
  if (!departure) return;
  clearTimeout(departure.timer);
  clearTimeout(departure.holdTimer);
  departures.delete(userId);
  if (!departures.size) departedLobbies.delete(roomCode);
}

function _clearDepartures(roomCode) {
  for (const userId of [...departedLobbies.get(roomCode)?.keys() ?? []]) _forgetDeparture(roomCode, userId);
}

function _rememberDeparture(roomCode, { userId, displayName, avatarId, isGuest, isHost: wasHost, guestRecoveryKey, teamId }, left) {
  if (!departedLobbies.has(roomCode)) departedLobbies.set(roomCode, new Map());
  const departure = { userId, displayName, avatarId, isGuest, isHost: false, wasHost, guestRecoveryKey, teamId, reservedUntil: 0 };
  // Home can offer a return for twelve hours, but the seat is exclusive only during the reconnect window.
  departure.timer = setTimeout(() => _forgetDeparture(roomCode, userId), 12 * 60 * 60 * 1000);
  departure.timer.unref?.();
  if (!left) {
    departure.reservedUntil = Date.now() + HOST_RECONNECT_WINDOW_MS;
    departure.holdTimer = setTimeout(() => {
      departure.reservedUntil = 0;
      _broadcastRoster(roomCode);
    }, HOST_RECONNECT_WINDOW_MS);
    departure.holdTimer.unref?.();
  }
  departedLobbies.get(roomCode).set(userId, departure);
}

/** Takes a connected player off the roster. The crown waits a while for a host who comes back. */
function _removeClient(roomCode, clients, { userId, isHost, isGuest }) {
  clients.delete(userId);
  console.log(`[RoomWS] leave room=${roomCode} user=${userId} players=${clients.size}`);

  if (clients.size > 0) {
    _broadcastRoster(roomCode);
    if (isHost) _startHostTransferTimer(roomCode, userId, isGuest);
  } else {
    _cancelHostTransferTimer(roomCode);
    roomClients.delete(roomCode);
    roomMeta.delete(roomCode);
  }
}

/** Closes a refused player's lobby connection. Only a player who can still answer keeps the seat. */
function _closeRefusedPlayer(roomCode, userId, refusal) {
  const clients = roomClients.get(roomCode);
  const entry = clients?.get(userId);
  if (refusal.code !== 'rules_required') {
    _forgetDeparture(roomCode, userId);
    // Before the socket closes, because its close would hold the seat again.
    if (entry) _removeClient(roomCode, clients, entry);
    else _broadcastRoster(roomCode);
  }
  if (entry) closeRefused(entry.ws, refusal);
}

/** Takes refused players out of the seats about to be dealt, so that bots fill them. */
function dropRefusedSeats(roomCode, occupiedSeats) {
  for (const [seatIndex, { playerId }] of occupiedSeats) {
    const refusal = newSeatRefusal(playerId);
    if (!refusal) continue;
    occupiedSeats.delete(seatIndex);
    _closeRefusedPlayer(roomCode, playerId, refusal);
  }
}

function recentlyLeftLobby(playerId, roomCode) {
  return departedLobbies.get(roomCode)?.has(playerId) ?? false;
}

/**
 * Build the serialisable player list for a room, with the names this viewer may see.
 * Without a viewer, every name is app-made.
 * @param {string} roomCode
 * @param {string|null} [viewerId]
 * @returns {Array<{userId, displayName, isGuest, isHost, teamId}>}
 */
function getRoomPlayers(roomCode, viewerId) {
  return _toPublicPlayers([...roomClients.get(roomCode)?.values() ?? []], viewFor(viewerId, []));
}

function _toPublicPlayers(entries, view) {
  return entries.map((entry) => {
    const { userId, avatarId, isGuest, isHost, teamId } = entry;
    return { userId, displayName: view.nameOf(_named(entry)), avatarId: avatarId ?? null, isGuest, isHost, teamId };
  });
}

/** A lobby entry in the form that views know. */
function _named({ userId, displayName }) {
  return { playerId: userId, displayName };
}

function _rosterOf(roomCode, clients) {
  // Held seats go in a field of their own, because older pages count everyone in `players` as connected.
  const held = [...seatedPlayers(roomCode, clients).values()].filter(({ userId }) => !clients.has(userId));
  const connected = [...clients.values()];
  return {
    named: [...connected, ...held].map(_named),
    messageFor: (view) => ({
      type: 'room_players', players: _toPublicPlayers(connected, view), reconnecting: _toPublicPlayers(held, view),
    }),
  };
}

function _broadcastRoster(roomCode) {
  const clients = roomClients.get(roomCode);
  if (!clients) return;
  const { named, messageFor } = _rosterOf(roomCode, clients);
  broadcastToViews(roomCode, named, messageFor);
}

function _sendOwnView(roomCode, userId) {
  const clients = roomClients.get(roomCode);
  const ws = clients.get(userId)?.ws;
  if (ws?.readyState !== 1 /* OPEN */) return;
  ws.send(JSON.stringify({ type: 'blocked_players', blockedPlayerIds: [...getPolicy(userId).blocked] }));
  const { named, messageFor } = _rosterOf(roomCode, clients);
  ws.send(JSON.stringify(messageFor(viewFor(userId, named))));
}

function _lobbiesOf(userId) {
  return [...roomClients.keys()].filter((roomCode) => seatedPlayers(roomCode).has(userId));
}

live.register({
  refresh(userId, onlyTheirs) {
    for (const roomCode of _lobbiesOf(userId)) {
      if (onlyTheirs) _sendOwnView(roomCode, userId);
      else _broadcastRoster(roomCode);
    }
  },
  inUse: () => [...roomClients.keys(), ...departedLobbies.keys()].flatMap((roomCode) => [..._occupiedLobbySeats(roomCode).keys()]),
  roomsOf: (userId) => _lobbiesOf(userId).map((roomCode) => ({
    roomId: roomMeta.get(roomCode)?.roomId, roomCode,
    players: [...seatedPlayers(roomCode).values()].map((entry) => ({ ..._named(entry), isGuest: entry.isGuest })),
  })),
  suspend(userId) {
    const refusal = newSeatRefusal(userId);
    if (!refusal) return true;
    // Not _lobbiesOf, because a seat is also held while nobody is connected.
    for (const roomCode of new Set([...roomClients.keys(), ...departedLobbies.keys()])) {
      if (seatedPlayers(roomCode).has(userId)) _closeRefusedPlayer(roomCode, userId, refusal);
    }
    return true;
  },
  clean(userId) {
    for (const seats of [...roomClients.values(), ...departedLobbies.values()]) {
      const entry = seats.get(userId);
      if (entry) entry.displayName = allowedName(userId, entry.displayName);
    }
    return true;
  },
});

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

function _updateWaitingHost(roomCode, previousHostId, previousHostIsGuest, columns) {
  let query = getSupabase().from('rooms').update(columns)
    .eq('code', roomCode).eq('status', 'waiting').eq('is_matchmaking', false);
  query = previousHostId
    ? query.eq(previousHostIsGuest ? 'host_guest_id' : 'host_user_id', previousHostId)
    : query.is('host_user_id', null).is('host_guest_id', null);
  return query.select('code').maybeSingle();
}

async function _executeHostTransfer(roomCode, previousHostId = null, previousHostIsGuest = false, chosenId = null) {
  const clients = roomClients.get(roomCode);
  if (!clients?.size) return;
  const candidateId = chosenId ?? clients.keys().next().value;
  const candidate = clients.get(candidateId);
  let newHostId = candidateId;
  let newHostIsGuest = candidate.isGuest;
  try {
    const { data, error } = await _updateWaitingHost(roomCode, previousHostId, previousHostIsGuest, hostColumns(candidateId, candidate.isGuest));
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

  _publishRoomHost(roomCode, clients, newHostId, newHostIsGuest);
  return true;
}

function _hostChanged(host, view) {
  return { type: 'host_changed', newHostId: host.userId, newHostName: view.nameOf(_named(host)) };
}

function _publishRoomHost(roomCode, clients, newHostId, newHostIsGuest) {
  const lookup = pendingRoomLookups.get(roomCode);
  if (lookup) Object.assign(lookup.changes, hostColumns(newHostId, newHostIsGuest));
  if (roomClients.get(roomCode) !== clients || !clients?.size) return;
  for (const [id, entry] of clients) entry.isHost = id === newHostId;
  const newHostEntry = clients.get(newHostId);
  if (!newHostEntry) {
    if (hostTransferTimers.get(roomCode)?.previousHostId !== newHostId) _cancelHostTransferTimer(roomCode);
    _startHostTransferTimer(roomCode, newHostId, newHostIsGuest);
    _broadcastRoster(roomCode);
    return;
  }
  _cancelHostTransferTimer(roomCode);

  // Notify all connected clients of the authority change.
  broadcastToViews(roomCode, [_named(newHostEntry)], (view) => _hostChanged(newHostEntry, view));

  // Broadcast the updated player list so all isHost crown icons refresh.
  _broadcastRoster(roomCode);
}

async function _restoreGuestHost(roomCode, signIn) {
  if (_hostSignIns.get(roomCode) !== signIn) return;
  const { guestId, userId } = signIn;
  try {
    // The account write can commit even if the incoming socket or the database response disappears.
    const restored = await _updateWaitingHost(roomCode, userId, false, hostColumns(guestId, true));
    if (restored.error) throw restored.error;
    let current = { status: 'waiting', ...hostColumns(guestId, true) };
    if (!restored.data) {
      const result = await getSupabase().from('rooms').select('status, host_user_id, host_guest_id')
        .eq('code', roomCode).maybeSingle();
      if (result.error) throw result.error;
      current = result.data;
    }
    if (_hostSignIns.get(roomCode) !== signIn) return;
    if (current?.status === 'waiting') {
      _publishRoomHost(roomCode, roomClients.get(roomCode), storedHostId(current), Boolean(current.host_guest_id));
    }
    _hostSignIns.delete(roomCode);
  } catch (err) {
    console.error('[RoomWS] Could not restore guest host:', roomCode, err.message);
    if (_hostSignIns.get(roomCode) !== signIn) return;
    signIn.timer = setTimeout(() => _restoreGuestHost(roomCode, signIn), HEARTBEAT_INTERVAL_MS);
    signIn.timer.unref?.();
  }
}

/**
 * Send every connected lobby player their own version of a message that names `players`.
 *
 * @param {string} roomCode
 * @param {Array<{ playerId: string, displayName: string }>} players Everyone the message names.
 * @param {(view: Object) => Object} buildMessage Runs once for all who share a view.
 */
function broadcastToViews(roomCode, players, buildMessage) {
  const payloads = new Map();
  for (const { userId, ws } of roomClients.get(roomCode)?.values() ?? []) {
    if (ws.readyState !== 1 /* OPEN */) continue;
    const view = viewFor(userId, players);
    if (!payloads.has(view.key)) payloads.set(view.key, JSON.stringify(buildMessage(view)));
    ws.send(payloads.get(view.key));
  }
}

/**
 * Send a JSON message to every connected lobby player. A message with a name goes through broadcastToViews.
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
function resolveUserFromToken(token, ws) {
  return resolveSocketIdentity(ws, token, getSupabase);
}

// ---------------------------------------------------------------------------
// Room DB lookup
// ---------------------------------------------------------------------------

const ROOM_LOOKUP_TIMEOUT_MS = 10_000;
const pendingRoomLookups = new Map();
const _closureChecks = new Map();

function closePendingRoomLookup(roomCode, closeCode, reason) {
  const lookup = pendingRoomLookups.get(roomCode);
  if (!lookup) return;
  pendingRoomLookups.delete(roomCode);
  lookup.controller.abort();
  for (const ws of lookup.sockets) closeWithNotice(ws, closeCode, reason);
}

function _joinRoomLookup(roomCode, ws) {
  let lookup = pendingRoomLookups.get(roomCode);
  if (!lookup) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROOM_LOOKUP_TIMEOUT_MS);
    timer.unref?.();
    // A late upstream response must not hold admission open once the shared deadline expires.
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    lookup = {
      controller,
      sockets: new Set(),
      changes: {},
      result: Promise.race([_fetchRoomMeta(roomCode, controller.signal), aborted])
        .finally(() => clearTimeout(timer)),
    };
    pendingRoomLookups.set(roomCode, lookup);
  }
  lookup.sockets.add(ws);
  return lookup;
}

/**
 * Fetch minimal room metadata from Supabase (connection-time check).
 * @param {string} roomCode
 * @returns {Promise<{id: string, host_user_id: string|null, host_guest_id: string|null, status: string, player_count: number, is_matchmaking: boolean}|null>}
 */
async function _fetchRoomMeta(roomCode, signal) {
  const supabase = getSupabase();
  const columns = 'id, host_user_id, host_guest_id, status, player_count, is_matchmaking, memory_hints_enabled';
  const { data: room, error } = await readRoomWithStartRecovery(supabase, () => withRoomVoiceColumn(includeVoice => {
    signal.throwIfAborted();
    return supabase.from('rooms').select(columns + (includeVoice ? ', voice_enabled' : ''))
      .eq('code', roomCode).abortSignal(signal).maybeSingle();
  }), signal);
  if (error) throw error;
  return room;
}

const LOBBY_SETTINGS = {
  set_memory_hints: { column: 'memory_hints_enabled', event: 'memory_hints_changed', label: 'memory hints' },
  set_voice_enabled: { column: 'voice_enabled', event: 'voice_enabled_changed', label: 'voice chat' },
};

async function _setLobbySetting(ws, roomCode, userId, isGuest, { column, event, label }, enabled) {
  try {
    const { data, error } = await getSupabase().from('rooms')
      .update({ [column]: enabled })
      .eq('code', roomCode).eq('status', 'waiting').eq('is_matchmaking', false)
      .eq(isGuest ? 'host_guest_id' : 'host_user_id', userId)
      .select(column).maybeSingle();
    if (!error && data) {
      const lookup = pendingRoomLookups.get(roomCode);
      if (lookup) lookup.changes[column] = data[column];
      broadcast(roomCode, { type: event, enabled: data[column] });
      return;
    }
  } catch (err) {
    console.error(`[RoomWS] Could not update ${label}:`, err.message);
  }
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', message: `Could not change ${label}. Check that the lobby is still open.` }));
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
 * }|null>}
 */
async function fetchRoomMetaFull(roomCode, rethrow = false) {
  try {
    const supabase = getSupabase();
    const { data: room, error } = await readRoomWithStartRecovery(supabase, () => supabase
      .from('rooms')
      .select('id, host_user_id, host_guest_id, is_matchmaking, status, player_count, card_removal_variant')
      .eq('code', roomCode)
      .maybeSingle());

    if (error) throw error;
    return room;
  } catch (err) {
    if (rethrow) throw err;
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
    const host = { playerId: userId, displayName };
    targetEntry.ws.send(
      JSON.stringify({ type: 'kicked', by: viewFor(targetId, [host]).nameOf(host) }),
    );
    closeWithNotice(targetEntry.ws, 4010, 'Kicked by host');
  }

  // Remove from room immediately (before the close event fires)
  clients.delete(targetId);

  // Broadcast updated player list
  _broadcastRoster(roomCode);
}

/** Hands the lobby to another connected player. */
async function _handleMakeHost({ ws, userId, isGuest, isHost, roomCode, clients }, { targetId }) {
  const allowed = isHost && targetId !== userId && clients.has(targetId);
  if (allowed && await _executeHostTransfer(roomCode, userId, isGuest, targetId)) return;
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', message: 'Could not change the host. Check that the lobby is still open.' }));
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
// Support both flat { teamId } and wrapped { payload: { teamId } }.
function _teamIdFrom(message) {
  const raw = message.teamId ?? message.payload?.teamId;
  // Number() throws on some objects, so only primitives are coerced.
  return typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
}

function handleChangeTeam(ctx, message) {
  const { ws, userId, roomCode, clients } = ctx;
  const teamId = _teamIdFrom(message);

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
  for (const seat of _occupiedLobbySeats(roomCode, clients).values()) {
    if (seat.teamId === teamId) targetTeamCount++;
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
  _broadcastRoster(roomCode);
}

// ---------------------------------------------------------------------------
// Set-avatar handler
// ---------------------------------------------------------------------------

const latestAvatarRequest = new WeakMap();

/**
 * Process a set_avatar message from a player.
 * Expected shape: { type: 'set_avatar', avatarId: string }
 *
 * Updates the in-memory entry (so the game seats inherit it), persists it on
 * the guest session (so a refresh keeps it), and broadcasts room_players.
 */
async function handleSetAvatar(ctx, message) {
  const { ws, userId, roomCode, clients } = ctx;
  const { avatarId } = message;

  const entry = clients.get(userId);
  if (!entry) {
    ws.send(JSON.stringify({ type: 'error', message: 'Player not found in room' }));
    return;
  }
  if (entry.ws !== ws) return;
  const request = Symbol();
  latestAvatarRequest.set(entry, request);
  const entitled = isRewardAvatar(avatarId) && entry.isGuest === false && await ownsRewardAvatar(getSupabase(), userId, avatarId);
  if (clients.get(userId) !== entry || entry.ws !== ws || latestAvatarRequest.get(entry) !== request) return;
  if (!entitled && !VALID_AVATAR_IDS.includes(avatarId)) {
    ws.send(JSON.stringify({ type: 'error', message: `avatarId must be one of: ${VALID_AVATAR_IDS.join(', ')}` }));
    return;
  }

  if (entry.avatarId === avatarId) return;

  if (!entitled && Array.from(_occupiedLobbySeats(roomCode, clients).values()).some(player => player.avatarId === avatarId)) {
    ws.send(JSON.stringify({ type: 'error', message: 'Avatar already taken' }));
    return;
  }

  entry.avatarId = avatarId;
  if (entry.isGuest) updateGuestAvatar(userId, avatarId);

  _broadcastRoster(roomCode);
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
  const teamId = _teamIdFrom(message);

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
    if (_startingRooms.has(roomCode) || _occupiedLobbySeats(roomCode, clients).size !== playerCount ||
        !opponent || opponent.teamId !== teamId || targetEntry.teamId === teamId) {
      ws.send(JSON.stringify({ type: 'error', message: 'The lobby changed. Choose two players on opposite teams to swap.' }));
      return;
    }
    opponent.teamId = targetEntry.teamId;
    targetEntry.teamId = teamId;
    _broadcastRoster(roomCode);
    return;
  }

  if (targetEntry.teamId === teamId) return;

  let targetTeamCount = 0;
  for (const seat of _occupiedLobbySeats(roomCode, clients).values()) {
    if (seat.teamId === teamId) targetTeamCount++;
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
  _broadcastRoster(roomCode);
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
 * ALL connected clients (human players) so they navigate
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
async function handleStartGame(ctx, { botDifficulty } = {}) {
  const { isHost, roomCode, clients } = ctx;
  let { ws } = ctx;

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

  if (botDifficulty !== undefined && !BOT_DIFFICULTIES.includes(botDifficulty)) {
    ws.send(JSON.stringify({ type: 'error', message: 'Choose an available bot difficulty.' }));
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
    let dbRoom;
    try {
      dbRoom = await fetchRoomMetaFull(roomCode, true);
    } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Failed to start game. Please try again.' }));
      return;
    }
    if (!dbRoom || dbRoom.is_matchmaking) {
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

    const refusal = newSeatRefusal(ctx.userId);
    if (refusal) {
      _closeRefusedPlayer(roomCode, ctx.userId, refusal);
      return;
    }

    const playerCount = dbRoom.player_count || 6;
    const variant     = dbRoom.card_removal_variant || 'remove_7s';
    const roomId      = dbRoom.id;

    // ── Validate player count and team balance ───────────────────
    // Server-enforced: checks that no team exceeds playerCount/2 humans and that
    // the lobby is not empty. Bots will fill any remaining empty seats.
    const seated = seatedPlayers(roomCode, clients);
    const validation = validateStartGame(seated, playerCount);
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

    // The host may have left, reconnected or handed over the crown while the room row was read.
    let host = _seatedHost(clients, ctx.userId);
    if (!host) {
      (clients.get(ctx.userId)?.ws ?? ws).send(JSON.stringify({ type: 'error', code: 'HOST_ONLY', message: 'Only the host can start the game' }));
      return;
    }
    ws = host.ws;

    // ── Build seat snapshot, with the seats of players who are reconnecting ────
    const occupiedSeats = buildOccupiedSeats(seated, playerCount);

    // ── Cancel any active lobby fill timer ────────────────────────────────────
    let claimed;
    try {
      const column = host.isGuest ? 'host_guest_id' : 'host_user_id';
      claimed = await _claimRoomStart(getSupabase(), roomCode, 'waiting', column, ctx.userId);
      ws = clients.get(ctx.userId)?.ws ?? ws;
      if (!claimed) {
        ws.send(JSON.stringify({ type: 'error', code: 'ROOM_NOT_WAITING', message: 'Room or host changed before the game could start.' }));
        return;
      }
    } catch (err) {
      ws = clients.get(ctx.userId)?.ws ?? ws;
      ws.send(JSON.stringify({ type: 'error', message: 'Failed to start game. Please try again.' }));
      return;
    }
    host = _seatedHost(clients, ctx.userId);
    if (!host) {
      await _releaseFailedStart(getSupabase(), roomCode, claimed.game_start_id);
      ws.send(JSON.stringify({ type: 'error', code: 'HOST_ONLY', message: 'Only the host can start the game' }));
      return;
    }
    const lateRefusal = newSeatRefusal(ctx.userId);
    if (lateRefusal) {
      await _releaseFailedStart(getSupabase(), roomCode, claimed.game_start_id);
      _closeRefusedPlayer(roomCode, ctx.userId, lateRefusal);
      return;
    }

    // ── Detect empty seats and auto-fill with bots (gameInitService) ──────────
    // After the claim, because a player can be refused while it is on its way.
    dropRefusedSeats(roomCode, occupiedSeats);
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

    // ── Create in-memory game state ─────────────────────────────────────────────
    let gameState = null;
    try {
      const gameServer = _getGameServer();
      gameState = await gameServer.startGame({
        roomCode,
        roomId,
        hostPlayerId: ctx.userId,
        variant,
        playerCount,
        generation: claimed.game_start_id,
        botDifficulty: botDifficulty ?? getPendingRematch(roomCode)?.botDifficulty,
        memoryHintsEnabled: claimed.memory_hints_enabled,
        voiceEnabled: claimed.voice_enabled,
        seats: allSeats,
      }, getSupabase());
    } catch (err) {
      await _releaseFailedStart(getSupabase(), roomCode, claimed.game_start_id);
      console.error('[RoomWS] handleStartGame: createGame failed for room', roomCode, ':', err);
      ws.send(JSON.stringify({ type: 'error', message: 'Failed to initialise game. Please try again.' }));
      return;
    }

    // ── Broadcast 'lobby-starting' to all players ──────
    // This event triggers navigation to /game/<roomCode> in all connected

    broadcastToViews(roomCode, allSeats, (view) => ({
      type:      'lobby-starting',
      roomCode,
      seats:     allSeats.map((seat) => toPublicSeat(seat, view)),
      botsAdded: bots.map((b) => b.playerId),
    }));

    if (gameState) {
      // ── Schedule first bot turn if opening player is a bot ──────────────────
      // The delay gives clients 3 s to connect to /ws/game/<CODE> before the
      // bot fires.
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
// Rematch lobby
// ---------------------------------------------------------------------------

/**
 * Start the 30-second window for rematch players to reconnect to the room lobby.
 *
 * Called by gameSocketServer.handleRematchVote immediately after broadcasting
 * `rematch_start`. If all original human players reconnect before the window
 * expires the timer is cancelled and _executeRematchBotFill() runs immediately
 * via process.nextTick. Otherwise it fires after REMATCH_BOT_FILL_TIMEOUT_MS
 * and the normal seat hold covers absent players in the new game.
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

  _clearDepartures(code);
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
    const hostId = storedHostId(dbRoom);
    if (hostId && newSeatRefusal(hostId)) return;
    const roomId  = dbRoom.id;
    const clients = clientsOverride != null ? clientsOverride : getRoomClientMap(code);

    const occupiedSeats = new Map();
    for (const player of originalPlayers) {
      if (player.isBot || newSeatRefusal(player.playerId)) continue;
      const client = clients.get(player.playerId);
      const { customTaunts, ...seat } = player;
      occupiedSeats.set(player.seatIndex, {
        ...seat,
        displayName: client?.displayName ?? player.displayName,
        avatarId: client?.avatarId ?? player.avatarId,
      });
    }
    const { allSeats, botSeats } = buildGameSeats(playerCount, occupiedSeats);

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
      gameState = await gameServer.startGame({
        roomCode:    code,
        roomId,
        hostPlayerId: hostId,
        variant,
        playerCount,
        generation: claimed.game_start_id,
        botDifficulty: pending.botDifficulty,
        memoryHintsEnabled: claimed.memory_hints_enabled,
        voiceEnabled: claimed.voice_enabled,
        seats: allSeats,
      }, getSupabase());
    } catch (err) {
      await _releaseFailedStart(getSupabase(), code, claimed.game_start_id);
      console.error('[RoomWS] _executeRematchBotFill: createGame failed for room', code, ':', err);
      broadcast(code, { type: 'error', message: 'Failed to start rematch. Please try again.' });
      return;
    }

    // ── Broadcast lobby-starting to all connected clients ─────────────────────
    broadcastToViews(code, allSeats, (view) => ({
      type:      'lobby-starting',
      roomCode:  code,
      seats:     allSeats.map((seat) => toPublicSeat(seat, view)),
      botsAdded: botSeats.map((b) => b.playerId),
      isRematch: true,
    }));

    console.log(
      `[RoomWS] Rematch room ${code}: new game started — ` +
      `${allSeats.length} seats (${botSeats.length} bot(s)), variant=${variant}`
    );

    if (gameState) {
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
 * @returns {import('ws').WebSocketServer}
 */
function attachRoomSocketServer(httpServer) {
  let nextAdmission = 0;
  const wss = attachSocketRoute(httpServer, ROOM_SOCKET_PATH, _connect);

  const heartbeatTimer = setInterval(() => _broadcastHeartbeat(wss), HEARTBEAT_INTERVAL_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  wss.on('close', () => clearInterval(heartbeatTimer));

  async function _connect(ws, req) {
    ws.send(HEARTBEAT_PAYLOAD);
    const parsed = url.parse(req.url || '', true);

    // Extract room code from URL path
    const match = parsed.pathname.match(ROOM_SOCKET_PATH);
    const roomCode = match ? match[1].toUpperCase() : null;

    // Extract bearer token from query string
    const token =
      typeof parsed.query.token === 'string' ? parsed.query.token : null;

    if (rejectSpectatorConnection(ws, parsed.query)) return;

    // ── Validate room code ──────────────────────────────────────────────────
    if (!roomCode || !/^[A-Z0-9]{6}$/.test(roomCode)) {
      closeWithNotice(ws, 4000, 'Invalid room code');
      return;
    }

    // ── Resolve identity from bearer token ─────────────────────────────────
    const admissionOrder = ++nextAdmission;
    let userInfo;
    let previousGuestId;
    try {
      if (parsed.query.resumeGuest === '1') {
        // A guest token proves seat ownership without putting another credential in the URL.
        const [frame] = await readForSocket(ws, signal => once(ws, 'message', { signal }));
        previousGuestId = getGuestSession(JSON.parse(frame).guestToken)?.sessionId;
      }
      userInfo = await resolveUserFromToken(token, ws);
      if (userInfo?.isGuest) previousGuestId = null;
    } catch {
      if (ws.readyState === 1) closeWithNotice(ws, 4500, 'Could not verify session');
      return;
    }
    if (ws.readyState !== 1) return;
    if (!userInfo) {
      closeWithNotice(ws, 4001, 'Unauthorized');
      return;
    }
    // A sweep between the check and the seat would refuse a player who has answered.
    ws.once('close', live.holdPlayers([userInfo.userId, previousGuestId].filter(Boolean)));

    // ── Check that this player may take a seat ──────────────────────────────
    // Before the room lookup, because the row would be out of date after a slow check.
    let failedCheck;
    let hasEveryBlock = () => true;
    let blockers = [];
    // Whoever still has a seat is in memory, so a failed check cannot cost them the seat or the crown.
    // A sign-in always asks, because the guest can bring blocks and a suspension.
    if (previousGuestId || !seatedPlayers(roomCode).has(userInfo.userId) || newSeatRefusal(userInfo.userId)) {
      try {
        const db = getSupabase();
        if (previousGuestId) {
          hasEveryBlock = await live.mergeGuest(db, previousGuestId, userInfo.userId);
          blockers = await loadBlockers(db, userInfo.userId);
        } else {
          [blockers] = await Promise.all([
            loadBlockers(db, userInfo.userId),
            loadPolicies(db, [{ playerId: userInfo.userId, answer: userInfo.answer }]),
          ]);
        }
      } catch (err) {
        failedCheck = err;
      }
      if (ws.readyState !== 1) return;
    }

    // ── Verify room exists and is joinable ──────────────────────────────────

    const lookup = _joinRoomLookup(roomCode, ws);
    const forgetLookup = () => {
      lookup.sockets.delete(ws);
      if (!lookup.sockets.size && pendingRoomLookups.get(roomCode) === lookup) {
        pendingRoomLookups.delete(roomCode);
        if (ws.readyState !== 1) lookup.controller.abort();
      }
    };
    ws.once('close', forgetLookup);
    let signIn;
    try {
      const stored = await lookup.result;
      if (ws.readyState !== 1) return;
      if (previousGuestId && _hostSignIns.has(roomCode)) throw new Error('Host sign-in pending');
      // Host transfers and setting changes can commit while the shared row is in flight.
      const dbRoom = stored && { ...stored, ...lookup.changes };
      const { userId } = userInfo;
      if (previousGuestId && !failedCheck && !newSeatRefusal(userId) && dbRoom?.host_guest_id === previousGuestId &&
          dbRoom.status === 'waiting' && !dbRoom.is_matchmaking && !_startingRooms.has(roomCode) &&
          !isBlocked(roomCode, userId) && !isBlocked(roomCode, previousGuestId)) {
        // A host who already timed out cannot take the crown back from the next host.
        signIn = { userId, guestId: previousGuestId };
        _hostSignIns.set(roomCode, signIn);
        const columns = hostColumns(userId, false);
        const { data, error } = await _updateWaitingHost(roomCode, previousGuestId, true, columns);
        if (_hostSignIns.get(roomCode) !== signIn) return;
        if (error) throw error;
        if (!data) {
          _hostSignIns.delete(roomCode);
          throw new Error('Retry host lookup');
        }
        Object.assign(dbRoom, columns);
      }
      // Nothing may wait between this and the seat, or a block could still slip in.
      if (!hasEveryBlock()) failedCheck ??= new SafetyUnavailableError();
      const behind = addMissingBlocks(blockers, userId);
      const isSeated = _admit(ws, roomCode, userInfo, previousGuestId, dbRoom, admissionOrder, failedCheck);
      // Also whoever had the block already, because an ordinary load brings it to memory without a frame.
      const atTable = isSeated ? live.roomsOf(userId).flatMap(({ players }) => players.map(({ playerId }) => playerId)) : [];
      const told = new Set([...behind, ...blockers.filter((blockerId) => atTable.includes(blockerId))]);
      for (const blockerId of told) live.refreshOwnView(blockerId, [userId]);
      if (isSeated && signIn) {
        Object.assign(lookup.changes, hostColumns(userId, false));
        _hostSignIns.delete(roomCode);
      }
    } catch {
      if (ws.readyState === 1) closeWithNotice(ws, 4500, 'Could not look up room');
      return;
    } finally {
      if (signIn) await _restoreGuestHost(roomCode, signIn);
      ws.off('close', forgetLookup);
      forgetLookup();
    }
  }

  function _admit(ws, roomCode, userInfo, previousGuestId, dbRoom, admissionOrder, failedCheck) {
    if (ws.readyState !== 1 /* OPEN */) return;
    const { userId, displayName, avatarId = null, isGuest, guestRecoveryKey = null } = userInfo;
    if (!dbRoom || dbRoom.is_matchmaking) {
      closeWithNotice(ws, 4004, 'Room not found');
      return;
    }
    // The opening roster may have been frozen while this socket awaited the room row.
    if (_startingRooms.has(roomCode) || dbRoom.status === 'starting') {
      closeWithNotice(ws, 4500, 'Game start is pending');
      return;
    }
    if (dbRoom.status === 'in_progress' || getGame(roomCode)?.status === 'active') {
      closeWithNotice(ws, 4007, 'Game already started');
      return;
    }
    if (dbRoom.status !== 'waiting') {
      if (dbRoom.status === 'completed') closeWithNotice(ws, 4011, 'Game completed');
      else if (dbRoom.status === 'abandoned') closeWithNotice(ws, 4012, 'Game abandoned');
      else closeWithNotice(ws, 4005, dbRoom.status === 'cancelled' ? 'Lobby closed' : 'Room not accepting connections');
      return;
    }

    if (isBlocked(roomCode, userId) || (previousGuestId && isBlocked(roomCode, previousGuestId))) {
      closeWithNotice(ws, 4010, 'Kicked by host');
      return;
    }
    // Down here, so that a player whose game is already running is still sent to it.
    if (failedCheck) {
      closeWithNotice(ws, 4500, failedCheck.message);
      return;
    }
    const refusal = newSeatRefusal(userId);
    if (refusal) {
      // An answer brings a player straight back, so only then does an older tab or a held seat stay.
      if (refusal.code !== 'rules_required') _closeRefusedPlayer(roomCode, userId, refusal);
      closeRefused(ws, refusal);
      return;
    }
    const playerCount = dbRoom.player_count || 6;
    const occupied = _occupiedLobbySeats(roomCode);
    const guestSeat = occupied.get(previousGuestId);
    // Keep this check and clients.set synchronous so two joins cannot take the last seat.
    const seatId = guestSeat && !occupied.has(userId) ? previousGuestId : userId;
    if (isLobbyFullFor(roomCode, playerCount, seatId, occupied)) {
      closeWithNotice(ws, 4009, 'Room is full');
      return;
    }

    const clients = getRoomClientMap(roomCode);
    const departures = departedLobbies.get(roomCode);
    const wasHost = (departures?.get(userId) ?? departures?.get(previousGuestId))?.wasHost;
    const existingEntry = clients.get(userId);
    // A delayed account lookup can finish after a newer tab already owns this seat.
    if (existingEntry && existingEntry.admissionOrder > admissionOrder) {
      closeWithNotice(ws, 4006, 'This room was opened in another tab or window');
      return;
    }
    const lobbyAvatarId = occupied.get(userId)?.avatarId ?? guestSeat?.avatarId ?? chooseLobbyAvatar(avatarId, occupied.values());
    if (guestSeat) {
      const previous = clients.get(previousGuestId);
      clients.delete(previousGuestId);
      if (previous) closeWithNotice(previous.ws, 4013, 'Continue in the tab where you signed in');
      _forgetDeparture(roomCode, previousGuestId);
      const rematch = getPendingRematch(roomCode)?.players;
      const seat = rematch?.find(player => player.playerId === previousGuestId);
      if (seat) {
        if (rematch.some(player => player.playerId === userId)) {
          rematch.splice(rematch.indexOf(seat), 1);
        } else {
          Object.assign(seat, { playerId: userId, isGuest: false, displayName, avatarId: lobbyAvatarId });
          delete seat.guestRecoveryKey;
        }
      }
    }
    roomMeta.set(roomCode, { playerCount, roomId: dbRoom.id });

    // ── Determine host status ───────────────────────────────────────────────
    // A reconnecting player keeps the crown the lobby gave them, even after a transfer the row may not reflect yet.
    let isHost;
    if (existingEntry) {
      isHost = existingEntry.isHost || (!!previousGuestId && dbRoom.host_user_id === userId && !_hasConnectedHost(clients));
    } else {
      isHost = isRoomHost(dbRoom, userId) && !_hasConnectedHost(clients);
    }

    const teamId = occupied.get(userId)?.teamId ?? guestSeat?.teamId ?? autoAssignTeam(occupied, playerCount);
    _forgetDeparture(roomCode, userId);

    // ── Register client ─────────────────────────────────────────────────────
    // Second tab / fast reconnect: the stale socket must not remove this one on close.
    if (existingEntry && existingEntry.ws !== ws) closeWithNotice(existingEntry.ws, 4006, 'This room was opened in another tab or window');
    clients.set(userId, {
      ws,
      admissionOrder,
      userId,
      displayName,
      avatarId: lobbyAvatarId,
      isGuest,
      isHost,
      teamId,
      ...(guestRecoveryKey ? { guestRecoveryKey } : {}),
    });
    ws.once('close', _onClose);
    console.log(`[RoomWS] join room=${roomCode} user=${userId} players=${clients.size}`);
    recordRoomPlayers(getSupabase(), { roomId: dbRoom.id, roomCode }, [{ playerId: userId, displayName, isGuest }]);

    // ── Cancel any pending host-transfer timer for this room ─────────────────
    if (hostTransferTimers.has(roomCode) && _hasConnectedHost(clients)) {
      _cancelHostTransferTimer(roomCode);
      broadcast(roomCode, { type: 'host_reconnected', roomCode });
    }

    // ── Confirm connection to the joining client ────────────────────────────
    ws.send(JSON.stringify({
      type: 'connected', userId,
      botDifficulty: getPendingRematch(roomCode)?.botDifficulty,
      memoryHintsEnabled: dbRoom.memory_hints_enabled ?? true,
      voiceEnabled: dbRoom.voice_enabled,
      blockedPlayerIds: [...getPolicy(userId).blocked],
    }));

    // ── Broadcast updated player list to all players ──
    _broadcastRoster(roomCode);

    // A restart drops every socket without a close, so a lobby can come back with no host and no timer.
    const host = [...clients.values()].find(entry => entry.isHost);
    if (!host) {
      _startHostTransferTimer(roomCode, storedHostId(dbRoom), Boolean(dbRoom.host_guest_id));
    } else if (wasHost && !isHost) {
      ws.send(JSON.stringify(_hostChanged(host, viewFor(userId, [_named(host)]))));
    }

    // ── Notify rematch gathering countdown ─────────────────────
    // If a 30-second post-rematch gathering countdown is active for this room,
    // notify the game server that this player has rejoined so the countdown
    // state is updated and re-broadcast to all game-socket connections.
    try {
      const gameServer = _getGameServer();
      if (gameServer && typeof gameServer.notifyRematchPlayerJoined === 'function') {
        gameServer.notifyRematchPlayerJoined(roomCode, userId, guestSeat ? previousGuestId : undefined);
      }
    } catch (err) {
      // Non-fatal — gathering timer is best-effort
      console.warn(`[RoomWS] notifyRematchPlayerJoined error for room ${roomCode}:`, err.message);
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
    // A throw escaping a synchronous listener would end the process and every game on it.
    ws.on('message', (data) => {
      try {
        _onMessage(data);
      } catch (err) {
        console.error(`[RoomWS] Message handler failed for user="${userId}" room="${roomCode}"`, err);
      }
    });

    let left = false;
    function _onMessage(data) {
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

      if (message.type === 'leave') {
        left = true;
        // The proxy in front of the live server reports the closed connection seconds later.
        _onClose();
      } else if (message.type === 'kick_player') {
        handleKickPlayer(
          { ws, userId, displayName, isHost: liveIsHost, roomCode, clients },
          message,
        );
      } else if (message.type === 'make_host') {
        void _handleMakeHost({ ws, userId, isGuest, isHost: liveIsHost, roomCode, clients }, message);
      } else if (message.type === 'change_team') {
        handleChangeTeam({ ws, userId, roomCode, clients }, message);
      } else if (message.type === 'set_rematch_bot_difficulty') {
        const pending = getPendingRematch(roomCode);
        if (!liveIsHost) {
          ws.send(JSON.stringify({ type: 'error', code: 'HOST_ONLY', message: 'Only the host can change bot difficulty.' }));
        } else if (!BOT_DIFFICULTIES.includes(message.botDifficulty)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Choose an available bot difficulty.' }));
        } else if (pending && !_startingRooms.has(roomCode)) {
          pending.botDifficulty = message.botDifficulty;
          broadcast(roomCode, { type: 'rematch_bot_difficulty_changed', botDifficulty: pending.botDifficulty });
        }
      } else if (Object.hasOwn(LOBBY_SETTINGS, message.type)) {
        const setting = LOBBY_SETTINGS[message.type];
        if (!liveIsHost || typeof message.enabled !== 'boolean') {
          ws.send(JSON.stringify({ type: 'error', message: `Only the host can set ${setting.label} in a private lobby.` }));
          return;
        }
        if (message.type === 'set_voice_enabled' && message.enabled && !hasEnoughVoicePlayers([...clients.values()])) {
          ws.send(JSON.stringify({ type: 'error', message: 'Voice chat needs at least two signed-in players.' }));
          return;
        }
        void _setLobbySetting(ws, roomCode, userId, isGuest, setting, message.enabled);
      } else if (message.type === 'set_avatar') {
        handleSetAvatar({ ws, userId, roomCode, clients }, message);
      } else if (message.type === 'reassign_team') {
        handleReassignTeam({ ws, userId, isHost: liveIsHost, roomCode, clients }, message);
      } else if (message.type === 'start_game') {
        handleStartGame({ ws, userId, isHost: liveIsHost, roomCode, clients }, message);
      }
    }

    // ── Disconnect handler ──────────────────────────────────────────────────
    function _onClose() {
      rateLimiter.cleanup(ws);

      // Capture host status from in-memory entry before deleting it so that the
      // host-transfer timer can be started even if liveIsHost is false at this
      // moment due to a prior transfer.
      // A replaced or kicked socket can close long after the lobby emptied and was rebuilt; only the entry's own socket cleans up.
      const entry = clients.get(userId);
      if (!entry || entry.ws !== ws) return;
      const wasHost = entry.isHost;
      if (!isBlocked(roomCode, userId) && getGame(roomCode)?.status !== 'active') {
        // The crown waits for a host who left, so their seat does too.
        _rememberDeparture(roomCode, entry, left && !wasHost);
      }

      _removeClient(roomCode, clients, entry);
    }

    ws.on('error', (err) => {
      console.error(
        `[RoomWS] Error for user="${userId}" room="${roomCode}": ${err.message}`,
      );
    });
    return true;
  }

  return wss;
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Clear all in-memory room state (players).
 * Used in tests to reset state between cases.
 */
function _resetRoomState() {
  for (const signIn of _hostSignIns.values()) clearTimeout(signIn.timer);
  _hostSignIns.clear();
  for (const timer of _closureChecks.values()) clearTimeout(timer);
  _closureChecks.clear();
  for (const code of departedLobbies.keys()) _clearDepartures(code);
  roomClients.clear();
  roomMeta.clear();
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

/** Joining a lobby or waiting in it writes nothing to its row, so the clean-up of old rooms would close it around the players. */
async function refreshOpenLobbies() {
  if (!roomClients.size) return;
  // ponytail: the codes travel in the request's address, which holds about a thousand; send them in parts past that.
  const { error } = await getSupabase().from('rooms').update({ updated_at: new Date().toISOString() })
    .in('code', [...roomClients.keys()]).eq('status', 'waiting');
  if (error) throw new Error(error.message);
}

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
    const observed = roomClients.get(code)?.size
      || pendingRoomLookups.has(code);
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
  clearTimeout(_hostSignIns.get(code)?.timer);
  _hostSignIns.delete(code);
  _clearDepartures(code);
  clearTimeout(_closureChecks.get(code));
  _closureChecks.delete(code);
  closePendingRoomLookup(code, 4005, 'Lobby closed');
  cancelRematchBotFillTimer(code);
  clearPendingRematch(code);
  _getGameServer()._cancelRematchGathering?.(code);
  clearBlocklistRoom(code);
  _cancelHostTransferTimer(code);
  const clients = roomClients.get(code);
  for (const entry of clients?.values() ?? []) closeWithNotice(entry.ws, 4005, 'Lobby closed');
  clients?.clear();
  roomClients.delete(code);
  roomMeta.delete(code);
}

module.exports = {
  ROOM_SOCKET_PATH,
  reconcileLobbyClosure,
  closeCancelledLobby,
  closePendingRoomLookup,
  attachRoomSocketServer,
  recentlyLeftLobby,
  isLobbyFullFor,
  seatedPlayers,
  dropRefusedSeats,
  refreshOpenLobbies,
  _seatedHost,

  // Exported for unit testing:
  roomClients,
  roomMeta,
  hostTransferTimers,
  HOST_RECONNECT_WINDOW_MS,
  getRoomPlayers,
  broadcast,
  broadcastToViews,
  handleKickPlayer,
  handleChangeTeam,
  handleSetAvatar,
  handleReassignTeam,
  handleStartGame,
  buildOccupiedSeats,
  validateStartGame,
  buildSeatsFromClients,
  autoAssignTeam,
  resolveUserFromToken,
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
