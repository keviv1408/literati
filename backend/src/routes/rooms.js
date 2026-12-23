/**
 * Rooms API routes
 *
 * POST /api/rooms — Create a new private game room
 * GET /api/rooms/:code — Fetch room details by code
 * POST /api/rooms/:code/join — Join a room (blocked players receive 403)
 * POST /api/rooms/:code/kick — Host kicks a player (adds them to per-room blocklist)
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const { rateLimitHandler } = require('../middleware/rateLimitHandler');
const router = express.Router();

// Stricter limit for room creation only (not reads)
const roomCreationLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler('room-create', 'POST /api/rooms'),
  message: { error: 'Too many room creation attempts, please wait' },
  skip: () => process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development',
});
const { getSupabaseClient } = require('../db/supabase');
const {
  generateRoomCode,
  generateInviteCode,
} = require('../utils/roomCode');
const { BOT_DIFFICULTIES, findPlayerSeat, findReturningSeat, GAME_SNAPSHOT_FIELDS, readGameSnapshot } = require('../game/gameState');
const { getGame, getRoomConnections } = require('../game/gameStore');
const { getPendingRematch } = require('../game/pendingRematchStore');
const { hasRematch } = require('../game/rematchStore');
const { getGuestSession } = require('../sessions/guestSessionStore');
const { roomClients, isLobbyFullFor, recentlyLeftLobby, closeCancelledLobby, reconcileLobbyClosure } = require('../ws/roomSocketServer');
const { requireAuth, optionalAuth, extractBearerToken } = require('../middleware/auth');
const {
  blockPlayer,
  isBlocked,
  getBlockedPlayers,
  getPlayerIdentifier,
} = require('../rooms/roomBlocklist');
const { toPublicSeat } = require('../game/gameInitService');
const roomHost = require('../rooms/roomHost');
const { loadMissingPolicies } = require('../safety/policy');
const { admitsNewSeat, newSeatRefusal, requireSeat, returningSeatRefusal } = require('../safety/requireSeat');
const { viewFor } = require('../safety/views');

const MAX_ROOM_CODE_ATTEMPTS = 10;

function isRoomHost(room, user) {
  return roomHost.isRoomHost(room, user.isGuest ? user.sessionId : user.id);
}

function _inviteLink(code) {
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
  return new URL(`/room/${code}`, frontendUrl).href;
}

/**
 * Valid player counts for a Literature game room.
 * The spec allows 6 or 8 players (evenly split into two teams).
 */
const VALID_PLAYER_COUNTS = [6, 8];

/**
 * Valid card-removal variants.
 * The host selects which rank is removed from the standard 52-card deck
 * to produce the 48-card Literature deck.
 *
 * remove_2s — remove all four 2s
 * remove_7s — remove all four 7s (classic variant)
 * remove_8s — remove all four 8s
 */
const VALID_CARD_REMOVAL_VARIANTS = ['remove_2s', 'remove_7s', 'remove_8s'];

/**
 * Room status values.
 */
const ROOM_STATUS = {
  WAITING: 'waiting',    // Waiting for players to join
  STARTING: 'starting',  // All seats filled, countdown in progress
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
};

function _activeHostedRooms(db, user) {
  return db.from('rooms').select('id, code, status')
    .eq(user.isGuest ? 'host_guest_id' : 'host_user_id', getPlayerIdentifier(user))
    .in('status', [ROOM_STATUS.WAITING, ROOM_STATUS.STARTING, ROOM_STATUS.IN_PROGRESS])
    .order('created_at', { ascending: false });
}

function _withLiveRoomStatus(room) {
  if (room.status === ROOM_STATUS.STARTING && getGame(room.code)?.status === 'active') {
    return { ...room, status: ROOM_STATUS.IN_PROGRESS };
  }
  return room;
}

router.post('/:code/abandon', requireAuth, async (req, res) => {
  const code = req.params.code.toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) return res.status(400).json({ error: 'Invalid room code' });
  const hostColumn = req.user.isGuest ? 'host_guest_id' : 'host_user_id';
  try {
    const closed = await roomHost._cancelWaitingRoom(getSupabaseClient(), code, hostColumn, getPlayerIdentifier(req.user));
    if (!closed) return res.status(409).json({ error: 'Only the current host can close a waiting private lobby.' });
    closeCancelledLobby(code);
    return res.json({ code, status: 'cancelled' });
  } catch (err) {
    console.error('[rooms/abandon]', err);
    const room = await reconcileLobbyClosure(code);
    if (room && room[hostColumn] === getPlayerIdentifier(req.user)) {
      return res.json({ code, status: 'cancelled' });
    }
    return res.status(503).json({ error: 'Could not confirm the lobby closure. Please try again.' });
  }
});

/** A finished table waits for its rematch while somebody else is still there. */
function _hasRematchSeat(code, playerId, recoveryKey) {
  const game = hasRematch(code) ? getGame(code) : null;
  if (game?.status !== 'completed') return false;
  const seat = findReturningSeat(game.players, playerId, recoveryKey);
  return !!seat && [...getRoomConnections(code).keys()].some(id => id !== seat.playerId);
}

router.post('/return', requireAuth, async (req, res) => {
  const codes = req.body?.codes;
  if (!Array.isArray(codes) || codes.length > 20 || !codes.every(code => typeof code === 'string' && /^[A-Z0-9]{6}$/.test(code))) {
    return res.status(400).json({ error: 'Invalid room codes' });
  }
  const db = getSupabaseClient();
  const playerId = getPlayerIdentifier(req.user);
  const recoveryKey = req.user.isGuest && getGuestSession(extractBearerToken(req))?.recoveryKey;
  try {
    const { data: hosted, error } = await _activeHostedRooms(db, req.user);
    if (error) throw error;
    const hosting = hosted.length > 0;
    const candidates = [...new Set([...codes, ...hosted.map(room => room.code)])].filter(code => !isBlocked(code, playerId));
    if (!candidates.length) return res.json({ room: null, hosting });

    const rooms = await db.from('rooms').select('code, status, player_count, is_matchmaking')
      .in('code', candidates).in('status', [ROOM_STATUS.WAITING, ROOM_STATUS.STARTING, ROOM_STATUS.IN_PROGRESS]);
    if (rooms.error) throw rooms.error;
    const byCode = new Map(rooms.data
      .filter(room => !room.is_matchmaking || room.status === ROOM_STATUS.IN_PROGRESS)
      .map(room => [room.code, _withLiveRoomStatus(room)]));
    const hostedLobby = hosted.map(room => byCode.get(room.code))
      .find(room => room && room.status !== ROOM_STATUS.IN_PROGRESS)?.code;
    const games = new Map();
    const cold = [];
    for (const room of byCode.values()) {
      if (room.status !== ROOM_STATUS.IN_PROGRESS) continue;
      const game = getGame(room.code);
      if (game) games.set(room.code, game);
      else cold.push(room.code);
    }
    if (cold.length) {
      // The game socket also restores seats from the saved snapshot after a restart.
      const snapshots = await db.from('rooms').select(`code,${GAME_SNAPSHOT_FIELDS}`)
        .in('code', cold).eq('status', ROOM_STATUS.IN_PROGRESS);
      if (snapshots.error) throw snapshots.error;
      for (const row of snapshots.data) games.set(row.code, readGameSnapshot(row));
    }
    const otherLobby = hostedLobby ? { hostedLobby } : {};
    for (const code of candidates) {
      const room = byCode.get(code);
      if (!room || code === hostedLobby) continue;
      if (room.status === ROOM_STATUS.IN_PROGRESS) {
        const game = games.get(code);
        if (game?.status === 'active' && findReturningSeat(game.players, playerId, recoveryKey)) {
          return res.json({ room: { code, destination: 'game' }, hosting, ...otherLobby });
        }
      } else {
        const clients = roomClients.get(code);
        if (clients?.has(playerId) || (recentlyLeftLobby(playerId, code) && !isLobbyFullFor(code, room.player_count, playerId))) {
          return res.json({ room: { code, destination: 'lobby' }, hosting, ...otherLobby });
        }
      }
    }
    if (hostedLobby) return res.json({ room: { code: hostedLobby, destination: 'lobby' }, hosting });
    const finished = candidates.find(code => _hasRematchSeat(code, playerId, recoveryKey));
    return res.json({ room: finished ? { code: finished, destination: 'game' } : null, hosting });
  } catch {
    return res.status(500).json({ error: 'Could not check your room' });
  }
});

/**
 * POST /api/rooms
 *
 * Create a new private game room.
 *
 * Request body:
 * playerCount {number} 6 or 8
 * cardRemovalVariant {string} 'remove_2s' | 'remove_7s' | 'remove_8s'
 *
 * The authenticated user becomes the room host. Host userId is derived from
 * the validated JWT (req.user.id) rather than the request body to prevent
 * spoofing.
 *
 * Response 201: { room, inviteLink }
 *
 * Errors:
 * 400 — invalid input
 * 403 — the player may not take a seat: { error, code, until? }
 * 409 — host already has an active game
 * 500 — internal error
 * 503 — the safety check failed
 */
// The limiter comes last, so that a page retrying a failed check does not use up its rooms.
router.post('/', requireAuth, requireSeat, roomCreationLimiter, async (req, res) => {
  const { playerCount, cardRemovalVariant } = req.body;
  const hostUserId = req.user.isGuest ? req.user.sessionId : req.user.id;
  const hostIds = roomHost.hostColumns(hostUserId, req.user.isGuest);

  // ── Input validation ────────────────────────────────────────────────────────

  const validationErrors = [];

  if (playerCount === undefined || playerCount === null) {
    validationErrors.push('playerCount is required');
  } else if (!VALID_PLAYER_COUNTS.includes(Number(playerCount))) {
    validationErrors.push(
      `playerCount must be one of: ${VALID_PLAYER_COUNTS.join(', ')}`
    );
  }

  if (!cardRemovalVariant) {
    validationErrors.push('cardRemovalVariant is required');
  } else if (!VALID_CARD_REMOVAL_VARIANTS.includes(cardRemovalVariant)) {
    validationErrors.push(
      `cardRemovalVariant must be one of: ${VALID_CARD_REMOVAL_VARIANTS.join(', ')}`
    );
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const supabase = getSupabaseClient();

  // ── Enforce one active game per account ─────────────────────────────────────
  // A host may not create a new room while they have an existing room that is
  // waiting, starting, or in progress.
  try {
    const { data: activeRooms, error: existingError } = await _activeHostedRooms(supabase, req.user).limit(1);

    if (existingError) {
      console.error('Error checking existing rooms:', existingError);
      return res.status(500).json({ error: 'Failed to validate room eligibility' });
    }

    const existingRoom = activeRooms && activeRooms[0];
    if (existingRoom) {
      return res.status(409).json({
        error: 'You already have an active game room',
        existingRoom: {
          id: existingRoom.id,
          code: existingRoom.code,
          status: existingRoom.status,
        },
      });
    }
  } catch (err) {
    console.error('Unexpected error checking existing rooms:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }

  for (let attempt = 0; attempt < MAX_ROOM_CODE_ATTEMPTS; attempt++) {
    let roomCode;
    let inviteCode;
    try {
      roomCode = generateRoomCode();
      inviteCode = generateInviteCode();
    } catch (err) {
      console.error('Error generating room code or tokens:', err);
      return res.status(500).json({ error: 'Failed to generate room code' });
    }

    try {
      const { data: room, error } = await supabase
        .from('rooms')
        .insert({
          code: roomCode,
          invite_code: inviteCode,
          ...hostIds,
          player_count: Number(playerCount),
          card_removal_variant: cardRemovalVariant,
          status: ROOM_STATUS.WAITING,
        })
        .select('id, code, invite_code, host_user_id, host_guest_id, player_count, card_removal_variant, status, created_at, updated_at')
        .single();

      if (error?.code === '23505' && error.message?.includes('"rooms_code_unique"')) continue;
      if (error) {
        console.error('Error inserting room:', error);
        return res.status(500).json({ error: 'Failed to create room' });
      }
      return res.status(201).json({ room, inviteLink: _inviteLink(room.code) });
    } catch (err) {
      console.error('Unexpected error creating room:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }
  console.error(`Unable to generate unique room code after ${MAX_ROOM_CODE_ATTEMPTS} attempts`);
  return res.status(500).json({ error: 'Failed to generate room code' });
});

router.get('/active', (_req, res) => res.sendStatus(404));

/**
 * GET /api/rooms/:code
 *
 * Public. A token is optional, and decides which names the caller sees.
 *
 * Response 200: { room, inviteLink, viewerKnown: boolean }
 */
router.get('/:code', optionalAuth, async (req, res) => {
  const { code } = req.params;

  if (!code || typeof code !== 'string' || code.length !== 6) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  const supabase = getSupabaseClient();

  try {
    const { data: room, error } = await roomHost.readRoomWithStartRecovery(supabase, () => supabase
      .from('rooms')
      .select(
        'id, code, host_user_id, player_count, card_removal_variant, status, is_matchmaking, created_at, updated_at'
      )
      .eq('code', code.toUpperCase())
      .maybeSingle());

    if (error) {
      console.error('Error fetching room:', error);
      return res.status(500).json({ error: 'Failed to fetch room' });
    }

    if (!room || (room.is_matchmaking && [ROOM_STATUS.WAITING, ROOM_STATUS.STARTING].includes(room.status))) {
      return res.status(404).json({ error: 'Room not found' });
    }

    const { is_matchmaking, ...details } = room;
    const { getRoomPlayers } = require('../ws/roomSocketServer');
    const viewerId = getPlayerIdentifier(req.user);
    // A caller who cannot be loaded has no known age, so they still get app-made names.
    if (viewerId) await loadMissingPolicies(supabase, [{ playerId: viewerId, answer: req.user.answer }]);
    return res.status(200).json({
      room: { ..._withLiveRoomStatus(details), players: getRoomPlayers(room.code, viewerId) },
      inviteLink: _inviteLink(room.code),
      viewerKnown: Boolean(req.user),
    });
  } catch (err) {
    console.error('Unexpected error fetching room:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/rooms/:code/join
 *
 * Attempt to join a room by its code.
 * Requires authentication (guest or registered).
 *
 * Blocklist check: if the authenticated player's identifier appears on the
 * per-room blocklist they are rejected with 403 and cannot rejoin.
 *
 * This endpoint performs the eligibility gate; actual seat assignment is
 * handled by the WebSocket layer once the client connects.
 *
 * Response 200: { allowed: true, roomCode: string }
 * Response 400: { error: 'Invalid room code format' }
 * Response 401: unauthenticated
 * Response 403: { error: 'You have been removed from this room and cannot rejoin' }, or { error, code, until? }
 * Response 404: { error: 'Room not found' }
 * Response 409: { error: 'Room is full' }
 * Response 410: { error: 'This room is no longer accepting players' }
 * Response 503: the safety check failed, or the game is starting
 */
router.post('/:code/join', requireAuth, async (req, res) => {
  const { code } = req.params;

  // ── Validate room code format ────────────────────────────────────────────────
  if (!code || typeof code !== 'string' || code.length !== 6) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  const roomCode = code.toUpperCase();

  // ── Blocklist check ──────────────────────────────────────────────────────────
  // Derive the stable player identifier from the resolved session.
  const playerId = getPlayerIdentifier(req.user);

  if (playerId && isBlocked(roomCode, playerId)) {
    return res.status(403).json({
      error: 'You have been removed from this room and cannot rejoin',
    });
  }

  // ── Room existence and status check ─────────────────────────────────────────
  const supabase = getSupabaseClient();

  try {
    const { data: room, error } = await roomHost.readRoomWithStartRecovery(supabase, () => supabase
      .from('rooms')
      .select('id, code, status, player_count, is_matchmaking')
      .eq('code', roomCode)
      .maybeSingle());

    if (error) {
      console.error('Error fetching room for join:', error);
      return res.status(500).json({ error: 'Failed to look up room' });
    }

    if (!room || (room.is_matchmaking && [ROOM_STATUS.WAITING, ROOM_STATUS.STARTING].includes(room.status))) {
      return res.status(404).json({ error: 'Room not found' });
    }

    if (room.status === ROOM_STATUS.IN_PROGRESS) {
      let game = getGame(roomCode);
      if (!game) {
        const { data, error } = await supabase.from('rooms').select(GAME_SNAPSHOT_FIELDS)
          .eq('code', roomCode).eq('status', ROOM_STATUS.IN_PROGRESS).maybeSingle();
        if (error) throw error;
        game = data?.game_state && readGameSnapshot(data);
      }
      const recoveryKey = req.user.isGuest && getGuestSession(extractBearerToken(req))?.recoveryKey;
      const seat = game && findPlayerSeat(game.players, playerId, recoveryKey);
      const refusal = seat && returningSeatRefusal(seat.playerId);
      if (refusal) return res.status(403).json(refusal);
      if (!seat || seat.abandoned) {
        return res.status(403).json({ error: 'You are not a player in this game' });
      }
    } else if (room.status === ROOM_STATUS.STARTING) {
      return res.status(503).json({ error: 'Game start is pending' });
    } else if (room.status !== ROOM_STATUS.WAITING) {
      return res.status(410).json({ error: 'This room is no longer accepting players' });
    } else if (!await admitsNewSeat(req, res)) {
      return;
    } else if (isLobbyFullFor(roomCode, room.player_count, playerId)) {
      return res.status(409).json({ error: 'Room is full' });
    }

    return res.status(200).json({ allowed: true, roomCode: room.code });
  } catch (err) {
    console.error('Unexpected error in join route:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/rooms/:code/kick
 *
 * Host kicks (permanently removes) a player from the room.
 *
 * Only the room host may kick players. The kicked player's identifier is added
 * to the per-room in-memory blocklist so they cannot rejoin via
 * POST /api/rooms/:code/join or via the WebSocket handshake.
 *
 * Request body:
 * targetPlayerId {string} The stable identifier of the player to kick.
 * For registered users this is their user UUID.
 * For guests this is their guest sessionId.
 *
 * Response 200: { kicked: true, targetPlayerId: string }
 * Response 400: { error: '...' }
 * Response 401: unauthenticated
 * Response 403: { error: 'Only the room host can kick players' }
 * Response 404: { error: 'Room not found' }
 * Response 409: { error: 'Cannot kick from a completed or cancelled room' }
 */
router.post('/:code/kick', requireAuth, async (req, res) => {
  const { code } = req.params;
  const { targetPlayerId } = req.body;

  // ── Validate room code ───────────────────────────────────────────────────────
  if (!code || typeof code !== 'string' || code.length !== 6) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  // ── Validate targetPlayerId ──────────────────────────────────────────────────
  if (!targetPlayerId || typeof targetPlayerId !== 'string' || targetPlayerId.trim().length === 0) {
    return res.status(400).json({ error: 'targetPlayerId is required' });
  }

  const roomCode = code.toUpperCase();

  // ── Guests cannot be hosts (no host_user_id mapping for guests) ──────────────
  // The rooms table stores host_user_id as a registered-user UUID; guests
  // currently cannot own rooms in MVP. Reject guest kick attempts early.
  if (req.user.isGuest) {
    return res.status(403).json({ error: 'Only the room host can kick players' });
  }

  const supabase = getSupabaseClient();

  try {
    const { data: room, error } = await supabase
      .from('rooms')
      .select('id, code, host_user_id, host_guest_id, status')
      .eq('code', roomCode)
      .maybeSingle();

    if (error) {
      console.error('Error fetching room for kick:', error);
      return res.status(500).json({ error: 'Failed to look up room' });
    }

    if (!room) {
      return res.status(404).json({ error: 'Room not found' });
    }

    // ── Verify requester is the room host ────────────────────────────────────
    if (!isRoomHost(room, req.user)) {
      return res.status(403).json({ error: 'Only the room host can kick players' });
    }

    // ── Reject kick on terminal rooms ────────────────────────────────────────
    if (
      room.status === ROOM_STATUS.COMPLETED ||
      room.status === ROOM_STATUS.CANCELLED
    ) {
      return res.status(409).json({
        error: 'Cannot kick from a completed or cancelled room',
      });
    }

    // ── Add to per-room blocklist ─────────────────────────────────────────────
    blockPlayer(roomCode, targetPlayerId.trim());

    return res.status(200).json({
      kicked: true,
      targetPlayerId: targetPlayerId.trim(),
    });
  } catch (err) {
    console.error('Unexpected error in kick route:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/rooms/:code/blocklist
 *
 * Return the current blocklist for a room.
 * Only the room host may query this endpoint.
 *
 * Response 200: { roomCode: string, blockedPlayers: string[] }
 */
router.get('/:code/blocklist', requireAuth, async (req, res) => {
  const { code } = req.params;

  if (!code || typeof code !== 'string' || code.length !== 6) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  const roomCode = code.toUpperCase();

  // Guests cannot own rooms
  if (req.user.isGuest) {
    return res.status(403).json({ error: 'Only the room host can view the blocklist' });
  }

  const supabase = getSupabaseClient();

  try {
    const { data: room, error } = await supabase
      .from('rooms')
      .select('id, host_user_id, host_guest_id')
      .eq('code', roomCode)
      .maybeSingle();

    if (error) {
      console.error('Error fetching room for blocklist:', error);
      return res.status(500).json({ error: 'Failed to look up room' });
    }

    if (!room) {
      return res.status(404).json({ error: 'Room not found' });
    }

    if (!isRoomHost(room, req.user)) {
      return res.status(403).json({ error: 'Only the room host can view the blocklist' });
    }

    return res.status(200).json({
      roomCode,
      blockedPlayers: getBlockedPlayers(roomCode),
    });
  } catch (err) {
    console.error('Unexpected error fetching blocklist:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/rooms/:code/start
 *
 * Host explicitly starts a private room game.
 *
 * This endpoint validates and processes the game-start request server-side,
 * enforcing:
 * - Requester must be the room host (registered users only; guests cannot host).
 * - Room must be in 'waiting' status.
 * - Current connected human player count must not exceed the room's playerCount.
 * - Neither team may have more than playerCount/2 human players (team-balance rule).
 *
 * On success:
 * - Remaining seats are filled with bots (alternating seatIndex layout).
 * - In-memory GameState is created via gameSocketServer.createGame().
 * - Room status is set to 'starting' in Supabase.
 * - Initial game snapshot is persisted asynchronously (transitions → 'in_progress').
 * - 'game_starting' event is broadcast to all /ws/room/<CODE> WebSocket clients.
 *
 * Response 200:
 * { started: true, roomCode, seats: LobbySeat[], botsAdded: string[] }
 *
 * Errors:
 * 400 — player count / team balance validation failed
 * 403 — not the host (or guest user), or the player may not take a seat: { error, code, until? }
 * 404 — room not found
 * 409 — room is not in 'waiting' status
 * 500 — internal error
 */
router.post('/:code/start', requireAuth, requireSeat, async (req, res) => {
  const { code } = req.params;
  const botDifficulty = req.body?.botDifficulty;
  if (botDifficulty !== undefined && !BOT_DIFFICULTIES.includes(botDifficulty)) {
    return res.status(400).json({ error: 'Choose an available bot difficulty.' });
  }

  // ── Validate room code format ──────────────────────────────────────────────
  if (!code || typeof code !== 'string' || code.length !== 6) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  // Guests cannot be hosts in MVP
  if (req.user.isGuest) {
    return res.status(403).json({ error: 'Only registered users can host game rooms' });
  }

  const roomCode = code.toUpperCase();
  const supabase = getSupabaseClient();

  // ── Fetch room from Supabase ───────────────────────────────────────────────
  let room;
  try {
    const { data, error } = await roomHost.readRoomWithStartRecovery(supabase, () => supabase
      .from('rooms')
      .select('id, status, player_count, card_removal_variant, host_user_id, host_guest_id')
      .eq('code', roomCode)
      .maybeSingle());

    if (error) {
      console.error('[rooms/start] DB error:', error);
      return res.status(500).json({ error: 'Failed to look up room' });
    }

    if (!data) {
      return res.status(404).json({ error: 'Room not found' });
    }

    room = data;
  } catch (err) {
    console.error('[rooms/start] Unexpected error fetching room:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }

  // ── Host-only authorization ────────────────────────────────────────────────
  if (!isRoomHost(room, req.user)) {
    return res.status(403).json({ error: 'Only the room host can start the game' });
  }

  // ── Status guard ──────────────────────────────────────────────────────────
  if (room.status !== ROOM_STATUS.WAITING) {
    return res.status(409).json({
      error: `Cannot start: room is currently '${room.status}', expected 'waiting'`,
      code:  'ROOM_NOT_WAITING',
    });
  }

  const playerCount = room.player_count;

  // ── Read live player state from in-memory room socket store ───────────────
  // roomSocketServer.roomClients maps roomCode → Map<userId, ClientEntry>.
  const {
    roomClients,
    validateStartGame,
    buildSeatsFromClients,
    seatedPlayers,
    dropRefusedSeats,
    broadcastToViews,
    _seatedHost,
  } = require('../ws/roomSocketServer');

  const clients = roomClients.get(roomCode) || new Map();
  const seated = seatedPlayers(roomCode, clients);

  // ── Validate player count and team balance ───────────────────
  const validation = validateStartGame(seated, playerCount);
  if (!validation.valid) {
    return res.status(400).json({ error: validation.error, code: validation.errorCode });
  }
  const hostSeated = () => _seatedHost(clients, getPlayerIdentifier(req.user));
  if (!hostSeated()) return res.status(409).json({ error: 'Join the lobby as its host before starting the game.' });

  // ── Build human seat descriptors ──────────────────────────────────────────
  const humanSeats  = buildSeatsFromClients(seated, playerCount);
  const occupiedMap = new Map(humanSeats.map((s) => [s.seatIndex, s]));

  if (roomHost._startingRooms.has(roomCode)) return res.status(409).json({ error: 'A start is already in progress.' });
  roomHost._startingRooms.add(roomCode);
  let gameState;
  let allSeats;
  let bots;
  let claimed = false;
  try {
    claimed = await roomHost._claimRoomStart(supabase, roomCode, 'waiting', 'host_user_id', getPlayerIdentifier(req.user));
    if (!claimed) return res.status(409).json({ error: 'Room or host changed before the game could start.' });
    if (!hostSeated()) {
      await roomHost._releaseFailedStart(supabase, roomCode, claimed.game_start_id);
      return res.status(409).json({ error: 'Room or host changed before the game could start.' });
    }
    const refusal = newSeatRefusal(getPlayerIdentifier(req.user));
    if (refusal) {
      await roomHost._releaseFailedStart(supabase, roomCode, claimed.game_start_id);
      return res.status(403).json(refusal);
    }

    // ── Detect empty seats and auto-fill with bots (gameInitService) ────────
    // After the claim, because a player can be refused while it is on its way.
    dropRefusedSeats(roomCode, occupiedMap);
    const { buildGameSeats } = require('../game/gameInitService');
    const filled = buildGameSeats(playerCount, occupiedMap);
    allSeats = filled.allSeats;
    bots = filled.botSeats;
    if (filled.emptySlots.length > 0) {
      console.log(
        `[rooms/start] ${filled.emptySlots.length} empty seat(s) detected in room ` +
        `${roomCode} — filling with bots at indices: ${filled.emptySlots.join(', ')}`
      );
    }
    const { startGame, clearPendingRematchSettings } = require('../game/gameSocketServer');
    gameState = await startGame({
      hostPlayerId: getPlayerIdentifier(req.user),
      generation: claimed.game_start_id,
      roomCode,
      roomId:      room.id,
      variant:     room.card_removal_variant,
      botDifficulty: botDifficulty ?? getPendingRematch(roomCode)?.botDifficulty,
      memoryHintsEnabled: claimed.memory_hints_enabled,
      voiceEnabled: claimed.voice_enabled,
      playerCount,
      seats:       allSeats,
    }, supabase);
    // clear any stored pending rematch snapshot now that the new
    // game has been created — prevents stale data bleeding into future rounds.
    clearPendingRematchSettings(roomCode);
  } catch (err) {
    if (claimed && !gameState) await roomHost._releaseFailedStart(supabase, roomCode, claimed.game_start_id);
    console.error('[rooms/start] createGame error for room', roomCode, ':', err);
    return res.status(500).json({ error: 'Failed to initialise game' });
  } finally {
    roomHost._startingRooms.delete(roomCode);
  }

  const seatsFor = (view) => allSeats.map((seat) => toPublicSeat(seat, view));

  // ── Broadcast game_starting to all WebSocket clients ──────────────────────
  broadcastToViews(roomCode, allSeats, (view) => ({
    type:      'game_starting',
    roomCode,
    seats:     seatsFor(view),
    botsAdded: bots.map((b) => b.playerId),
  }));

  // ── Schedule first bot turn if opening player is a bot ────────────────────
  if (gameState && gameState.status === 'active') {
    const firstPlayer = gameState.players.find(
      (p) => p.playerId === gameState.currentTurnPlayerId,
    );
    if (firstPlayer && firstPlayer.isBot) {
      setTimeout(() => {
        try {
          const { scheduleBotTurnIfNeeded } = require('../game/gameSocketServer');
          scheduleBotTurnIfNeeded(gameState);
        } catch (err) {
          console.error('[rooms/start] scheduleBotTurn error for room', roomCode, ':', err);
        }
      }, 3000);
    }
  }

  return res.status(200).json({
    started:   true,
    roomCode,
    seats:     seatsFor(viewFor(getPlayerIdentifier(req.user), allSeats)),
    botsAdded: bots.map((b) => b.playerId),
  });
});

module.exports = router;
module.exports.VALID_PLAYER_COUNTS = VALID_PLAYER_COUNTS;
module.exports.VALID_CARD_REMOVAL_VARIANTS = VALID_CARD_REMOVAL_VARIANTS;
module.exports.ROOM_STATUS = ROOM_STATUS;
