'use strict';

/**
 * Unit tests for handleStartGame —
 *
 * Tests the host-initiated game-start flow that fills empty lobby seats with
 * smart bots and broadcasts 'lobby-starting' to all connected clients.
 *
 * Coverage:
 * A. Authorisation — only the host may start the game
 * B. Status guard — room must be in 'waiting' state
 * C. Bot filling — empty seats are filled with bots; occupied kept
 * D. Broadcast — 'lobby-starting' sent to all connected WS clients
 * E. Supabase — room status updated to 'starting'
 * F. Idempotency — concurrent duplicate calls are serialised / rejected
 * G. Edge cases — solo host (all bots), full room (no bots), 8-player
 */

const {
  handleStartGame,
  roomClients,
  roomMeta,
  _setSupabaseClientFactory,
  _setGameServer,
  _startingRooms,
  _resetRoomState,
} = require('../ws/roomSocketServer');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockWs(readyState = 1 /* OPEN */) {
  return {
    readyState,
    send:  jest.fn(),
    close: jest.fn(),
  };
}

function lastSent(ws) {
  const calls = ws.send.mock.calls;
  if (!calls.length) return null;
  return JSON.parse(calls[calls.length - 1][0]);
}

function allSent(ws) {
  return ws.send.mock.calls.map((c) => JSON.parse(c[0]));
}

function msgOfType(ws, type) {
  return allSent(ws).find((m) => m.type === type) ?? null;
}

/**
 * Build a chainable Supabase mock.
 * maybeSingle always returns `roomData`.
 */
function buildMockSupabase(roomData = null, updateError = null) {
  const maybySingle = jest.fn().mockResolvedValue({ data: roomData, error: null });
  const select      = jest.fn();
  const eq          = jest.fn();
  const update      = jest.fn();

  const chain = { select, eq, maybeSingle: maybySingle, update };
  select.mockReturnValue(chain);
  eq.mockReturnValue(chain);
  update.mockReturnValue({
    eq: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    maybeSingle: jest.fn().mockResolvedValue({ data: roomData, error: updateError }),
  });

  return {
    from:   jest.fn().mockReturnValue(chain),
    auth:   { getUser: jest.fn() },
    update,
    _chain: chain,
  };
}

/** Minimal mock game server that satisfies handleStartGame's needs. */
function buildMockGameServer() {
  return {
    startGame:              jest.fn().mockReturnValue({ status: 'active', players: [], currentTurnPlayerId: null }),
    scheduleBotTurnIfNeeded: jest.fn(),
  };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ROOM_CODE  = 'START1';
const ROOM_ID    = 'room-uuid-start1';
const HOST_ID    = 'host-start1';
const PLAYER1_ID = 'player1-start1';

function makeWaitingRoom(overrides = {}) {
  return {
    id:                   ROOM_ID,
    code:                 ROOM_CODE,
    host_user_id:         HOST_ID,
    player_count:         6,
    card_removal_variant: 'remove_7s',
    status:               'waiting',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  _resetRoomState();
  _startingRooms.clear();
  jest.clearAllMocks();
  // Inject a no-op game server by default so tests don't require game engine
  _setGameServer(buildMockGameServer());
});

afterEach(() => {
  _resetRoomState();
  _startingRooms.clear();
  _setGameServer(null);
  _setSupabaseClientFactory(null);
});

// ---------------------------------------------------------------------------
// Helper: register clients in roomClients and roomMeta
// ---------------------------------------------------------------------------

function registerClients(code, playerCount, entries) {
  if (!roomClients.has(code)) roomClients.set(code, new Map());
  const clients = roomClients.get(code);
  for (const e of entries) {
    clients.set(e.userId, e);
  }
  roomMeta.set(code, { playerCount });
}

// ---------------------------------------------------------------------------
// A. Authorisation
// ---------------------------------------------------------------------------

describe('A. Authorisation', () => {
});

// ---------------------------------------------------------------------------
// B. Status guard
// ---------------------------------------------------------------------------

describe('B. Status guard', () => {
  it('rejects when room status is "in_progress"', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom({ status: 'in_progress' }));
    _setSupabaseClientFactory(() => supabase);

    const ws = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const errMsg = msgOfType(ws, 'error');
    expect(errMsg).not.toBeNull();
    expect(errMsg.code).toBe('ROOM_NOT_WAITING');
  });

  it('rejects when room status is "starting"', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom({ status: 'starting' }));
    _setSupabaseClientFactory(() => supabase);

    const ws = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const errMsg = msgOfType(ws, 'error');
    expect(errMsg).not.toBeNull();
    expect(errMsg.code).toBe('ROOM_NOT_WAITING');
  });

  it('rejects when room is not found in DB', async () => {
    const supabase = buildMockSupabase(null);
    _setSupabaseClientFactory(() => supabase);

    const ws = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const errMsg = msgOfType(ws, 'error');
    expect(errMsg).not.toBeNull();
    expect(errMsg.message).toMatch(/room not found/i);
  });
});

// ---------------------------------------------------------------------------
// C. Bot filling
// ---------------------------------------------------------------------------

describe('C. Bot filling', () => {
  it('fills all 5 empty seats with bots when only host is present', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    expect(startMsg).not.toBeNull();
    expect(startMsg.botsAdded).toHaveLength(5);
    expect(startMsg.seats).toHaveLength(6);
  });

  it('fills 0 bots when the room is already at full capacity', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const wss = Array.from({ length: 6 }, () => createMockWs());
    const entries = [
      { userId: HOST_ID,          displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: wss[0] },
      { userId: 'p1', displayName: 'P1', isGuest: false, isHost: false, teamId: 2, ws: wss[1] },
      { userId: 'p2', displayName: 'P2', isGuest: false, isHost: false, teamId: 1, ws: wss[2] },
      { userId: 'p3', displayName: 'P3', isGuest: false, isHost: false, teamId: 2, ws: wss[3] },
      { userId: 'p4', displayName: 'P4', isGuest: false, isHost: false, teamId: 1, ws: wss[4] },
      { userId: 'p5', displayName: 'P5', isGuest: false, isHost: false, teamId: 2, ws: wss[5] },
    ];
    registerClients(ROOM_CODE, 6, entries);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: wss[0], userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(wss[0], 'lobby-starting');
    expect(startMsg).not.toBeNull();
    expect(startMsg.botsAdded).toHaveLength(0);
    expect(startMsg.seats).toHaveLength(6);
  });

  it('fills exactly 3 empty seats in an 8-player room with 5 humans', async () => {
    const room8 = makeWaitingRoom({ player_count: 8 });
    const supabase = buildMockSupabase(room8);
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    const entries = [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: 'p1',    displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: createMockWs() },
      { userId: 'p2',    displayName: 'P2',   isGuest: false, isHost: false, teamId: 1, ws: createMockWs() },
      { userId: 'p3',    displayName: 'P3',   isGuest: false, isHost: false, teamId: 2, ws: createMockWs() },
      { userId: 'p4',    displayName: 'P4',   isGuest: false, isHost: false, teamId: 1, ws: createMockWs() },
    ];
    registerClients(ROOM_CODE, 8, entries);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    expect(startMsg).not.toBeNull();
    expect(startMsg.botsAdded).toHaveLength(3);
    expect(startMsg.seats).toHaveLength(8);
  });

  it('all bot playerIds start with "bot_"', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    for (const botId of startMsg.botsAdded) {
      expect(botId).toMatch(/^bot_/);
    }
  });

  it('seats array is sorted by seatIndex', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    const indices = startMsg.seats.map((s) => s.seatIndex);
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]).toBeGreaterThan(indices[i - 1]);
    }
  });

  it('all 6 seat indices (0-5) are present', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    const seatIndices = new Set(startMsg.seats.map((s) => s.seatIndex));
    for (let i = 0; i < 6; i++) {
      expect(seatIndices.has(i)).toBe(true);
    }
  });

  it('human player is placed at seat 0 when on team 1', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    const seat0 = startMsg.seats.find((s) => s.seatIndex === 0);
    expect(seat0).toBeDefined();
    expect(seat0.playerId).toBe(HOST_ID);
    expect(seat0.isBot).toBe(false);
  });

  it('human player on team 2 is placed at seat 1', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: createMockWs() },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    const seat1 = startMsg.seats.find((s) => s.seatIndex === 1);
    expect(seat1).toBeDefined();
    expect(seat1.playerId).toBe(PLAYER1_ID);
    expect(seat1.isBot).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// D. Broadcast
// ---------------------------------------------------------------------------

describe('D. Broadcast', () => {
  it('broadcasts lobby-starting to ALL connected clients', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    const p1Ws   = createMockWs();

    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: p1Ws   },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    expect(msgOfType(hostWs, 'lobby-starting')).not.toBeNull();
    expect(msgOfType(p1Ws,   'lobby-starting')).not.toBeNull();
  });

  it('refuses a non-host', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);
    const gameServer = buildMockGameServer();
    _setGameServer(gameServer);

    const hostWs = createMockWs();
    const p1Ws   = createMockWs();

    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: p1Ws   },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: p1Ws, userId: PLAYER1_ID, isHost: false, roomCode: ROOM_CODE, clients });

    expect(msgOfType(p1Ws, 'error')).toEqual({
      type:    'error',
      code:    'HOST_ONLY',
      message: 'Only the host can start the game',
    });
    expect(msgOfType(hostWs, 'lobby-starting')).toBeNull();
    expect(msgOfType(p1Ws,   'lobby-starting')).toBeNull();
    expect(gameServer.startGame).not.toHaveBeenCalled();
    expect(_startingRooms.has(ROOM_CODE)).toBe(false);
  });

  it('lets the host start after a non-host was refused', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);
    const gameServer = buildMockGameServer();
    _setGameServer(gameServer);

    const hostWs = createMockWs();
    const p1Ws   = createMockWs();

    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: p1Ws   },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: p1Ws,   userId: PLAYER1_ID, isHost: false, roomCode: ROOM_CODE, clients });
    await handleStartGame({ ws: hostWs, userId: HOST_ID,    isHost: true,  roomCode: ROOM_CODE, clients });

    expect(msgOfType(hostWs, 'error')).toBeNull();
    expect(msgOfType(hostWs, 'lobby-starting')).not.toBeNull();
    expect(msgOfType(p1Ws,   'lobby-starting')).not.toBeNull();
    expect(gameServer.startGame).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-host without reading the room or taking the start lock', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);
    const lockSpy = jest.spyOn(_startingRooms, 'add');

    const hostWs = createMockWs();
    const p1Ws   = createMockWs();

    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: p1Ws   },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    try {
      await handleStartGame({ ws: p1Ws, userId: PLAYER1_ID, isHost: false, roomCode: ROOM_CODE, clients });

      expect(msgOfType(p1Ws, 'error').code).toBe('HOST_ONLY');
      expect(supabase.from).not.toHaveBeenCalled();
      expect(supabase._chain.maybeSingle).not.toHaveBeenCalled();
      expect(lockSpy).not.toHaveBeenCalledWith(ROOM_CODE);
    } finally {
      lockSpy.mockRestore();
    }
  });

  it('lets the host start while a non-host request is in flight', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);
    const gameServer = buildMockGameServer();
    _setGameServer(gameServer);

    const hostWs = createMockWs();
    const p1Ws   = createMockWs();

    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: p1Ws   },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    const nonHostCall = handleStartGame({ ws: p1Ws, userId: PLAYER1_ID, isHost: false, roomCode: ROOM_CODE, clients });
    const hostCall    = handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });
    await Promise.all([nonHostCall, hostCall]);

    expect(msgOfType(p1Ws, 'error').code).toBe('HOST_ONLY');
    expect(msgOfType(hostWs, 'error')).toBeNull();
    expect(msgOfType(hostWs, 'lobby-starting')).not.toBeNull();
    expect(gameServer.startGame).toHaveBeenCalledTimes(1);
  });

  it('lobby-starting payload includes roomCode', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const msg = msgOfType(hostWs, 'lobby-starting');
    expect(msg.roomCode).toBe(ROOM_CODE);
  });

  it('keeps a guest recovery key out of lobby-starting but passes it to startGame', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);
    const gameServer = buildMockGameServer();
    _setGameServer(gameServer);

    const key       = 'k'.repeat(32);
    const hostWs    = createMockWs();
    const guestWs   = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host',  isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'Guest', isGuest: true,  isHost: false, teamId: 2, ws: guestWs, guestRecoveryKey: key },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    for (const ws of [hostWs, guestWs]) {
      const raw = JSON.stringify(ws.send.mock.calls);
      expect(raw).not.toContain('guestRecoveryKey');
      expect(raw).not.toContain(key);
    }
    const { seats } = gameServer.startGame.mock.calls[0][0];
    expect(seats.find((s) => s.playerId === PLAYER1_ID).guestRecoveryKey).toBe(key);
  });

});

// ---------------------------------------------------------------------------
// E. Supabase
// ---------------------------------------------------------------------------

describe('E. Supabase status update', () => {
  it('updates room status to "starting"', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    expect(supabase.from).toHaveBeenCalledWith('rooms');
    expect(supabase.update).toHaveBeenCalledWith({ status: 'starting', game_start_id: expect.any(String) });
  });

  it('rejects game start when the database write fails', async () => {
    // First call (maybeSingle): return room data.
    // Subsequent calls (update): throw.
    const supabase = buildMockSupabase(makeWaitingRoom());
    supabase.update.mockReturnValue({
      eq: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockRejectedValue(new Error('DB write error')),
    });
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    expect(msgOfType(hostWs, 'lobby-starting')).toBeNull();
    expect(msgOfType(hostWs, 'error')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// F. Idempotency
// ---------------------------------------------------------------------------

describe('F. Idempotency guard', () => {
  it('rejects a second concurrent start_game call with ALREADY_STARTING', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    // Manually inject the idempotency lock
    _startingRooms.add(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const errMsg = msgOfType(hostWs, 'error');
    expect(errMsg).not.toBeNull();
    expect(errMsg.code).toBe('ALREADY_STARTING');
  });

  it('clears the idempotency lock after completion', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    expect(_startingRooms.has(ROOM_CODE)).toBe(false);
    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });
    expect(_startingRooms.has(ROOM_CODE)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// G. Edge cases
// ---------------------------------------------------------------------------

describe('G. Edge cases', () => {
  it('handles DB error in maybeSingle gracefully', async () => {
    const throwingSupabase = {
      from: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          eq: jest.fn().mockReturnValue({
            maybeSingle: jest.fn().mockRejectedValue(new Error('DB down')),
          }),
        }),
      }),
      auth: { getUser: jest.fn() },
      update: jest.fn(),
    };
    _setSupabaseClientFactory(() => throwingSupabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await expect(
      handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients })
    ).resolves.not.toThrow();

    // Should send an error to the host
    expect(msgOfType(hostWs, 'error')).not.toBeNull();
  });

  it('correctly assigns T1 humans to even seats and T2 to odd seats', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom());
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    const p1Ws   = createMockWs();
    const p2Ws   = createMockWs();

    registerClients(ROOM_CODE, 6, [
      { userId: HOST_ID,    displayName: 'Host', isGuest: false, isHost: true,  teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1',   isGuest: false, isHost: false, teamId: 2, ws: p1Ws   },
      { userId: 'p2',       displayName: 'P2',   isGuest: false, isHost: false, teamId: 1, ws: p2Ws   },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    const humanSeats = startMsg.seats.filter((s) => !s.isBot);

    for (const seat of humanSeats) {
      if (seat.teamId === 1) {
        expect(seat.seatIndex % 2).toBe(0); // even
      } else {
        expect(seat.seatIndex % 2).toBe(1); // odd
      }
    }
  });

  it('works correctly with an 8-player room', async () => {
    const supabase = buildMockSupabase(makeWaitingRoom({ player_count: 8 }));
    _setSupabaseClientFactory(() => supabase);

    const hostWs = createMockWs();
    registerClients(ROOM_CODE, 8, [
      { userId: HOST_ID, displayName: 'Host', isGuest: false, isHost: true, teamId: 1, ws: hostWs },
    ]);
    const clients = roomClients.get(ROOM_CODE);

    await handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });

    const startMsg = msgOfType(hostWs, 'lobby-starting');
    expect(startMsg).not.toBeNull();
    expect(startMsg.seats).toHaveLength(8);
    expect(startMsg.botsAdded).toHaveLength(7); // 8 - 1 host = 7 bots
  });
});

// ---------------------------------------------------------------------------
// H. The host must still hold a live seat when the roster is committed
// ---------------------------------------------------------------------------

describe('H. Host seat after the room read', () => {
  const GUEST_HOST_ID = 'guest-host-start1';

  function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  }

  // Applies the claim and release filters to one row, like the rooms table would.
  function statefulRooms(row, { holdRead, holdClaim } = {}) {
    const updates = [];
    const db = {
      from: () => ({
        select: () => {
          const query = {
            eq: () => query,
            abortSignal: () => query,
            maybeSingle: async () => {
              await holdRead?.promise;
              return { data: { ...row }, error: null };
            },
          };
          return query;
        },
        update: (changes) => {
          const filters = {};
          const apply = () => {
            updates.push(changes);
            if (!Object.entries(filters).every(([column, value]) => row[column] === value)) return { data: null, error: null };
            Object.assign(row, changes);
            return { data: { code: row.code, memory_hints_enabled: true }, error: null };
          };
          const query = {
            eq: (column, value) => { filters[column] = value; return query; },
            select: () => query,
            maybeSingle: async () => {
              if (changes.status === 'starting') await holdClaim?.promise;
              return apply();
            },
            then: (resolve, reject) => Promise.resolve().then(apply).then(resolve, reject),
          };
          return query;
        },
      }),
    };
    return { db, updates };
  }

  function hostRow(isGuest) {
    return makeWaitingRoom({
      code: ROOM_CODE,
      is_matchmaking: false,
      host_user_id: isGuest ? null : HOST_ID,
      host_guest_id: isGuest ? GUEST_HOST_ID : null,
    });
  }

  function seatLobby(hostId, isGuest) {
    const hostWs = createMockWs();
    const friendWs = createMockWs();
    registerClients(ROOM_CODE, 6, [
      { userId: hostId, displayName: 'Host', isGuest, isHost: true, teamId: 1, ws: hostWs },
      { userId: PLAYER1_ID, displayName: 'P1', isGuest: false, isHost: false, teamId: 2, ws: friendWs },
    ]);
    return { clients: roomClients.get(ROOM_CODE), hostWs, friendWs };
  }

  function leave(clients, userId) {
    clients.get(userId).ws.readyState = 3;
    clients.delete(userId);
  }

  const claimed = (updates) => updates.some((changes) => changes.status === 'starting');

  it.each([
    ['registered', HOST_ID, false],
    ['guest', GUEST_HOST_ID, true],
  ])('deals nothing when a %s host leaves during the room read, then starts once the host is back', async (_label, hostId, isGuest) => {
    const row = hostRow(isGuest);
    const holdRead = deferred();
    const { db, updates } = statefulRooms(row, { holdRead });
    _setSupabaseClientFactory(() => db);
    const gameServer = buildMockGameServer();
    _setGameServer(gameServer);
    const { clients, hostWs, friendWs } = seatLobby(hostId, isGuest);

    const starting = handleStartGame({ ws: hostWs, userId: hostId, isHost: true, roomCode: ROOM_CODE, clients });
    leave(clients, hostId);
    holdRead.resolve();
    await starting;

    expect(gameServer.startGame).not.toHaveBeenCalled();
    expect(claimed(updates)).toBe(false);
    expect(row).toMatchObject({ status: 'waiting' });
    expect(_startingRooms.has(ROOM_CODE)).toBe(false);
    expect(msgOfType(friendWs, 'lobby-starting')).toBeNull();

    const returnedWs = createMockWs();
    clients.set(hostId, { userId: hostId, displayName: 'Host', isGuest, isHost: true, teamId: 1, ws: returnedWs });
    await handleStartGame({ ws: returnedWs, userId: hostId, isHost: true, roomCode: ROOM_CODE, clients });

    expect(gameServer.startGame).toHaveBeenCalledTimes(1);
    expect(gameServer.startGame.mock.calls[0][0].seats).toContainEqual(expect.objectContaining({ playerId: hostId, isBot: false }));
    expect(msgOfType(returnedWs, 'lobby-starting')).not.toBeNull();
    expect(row.status).toBe('starting');
  });

  it('deals with the host seated and answers the new socket when the host reconnects during the read', async () => {
    const row = hostRow(false);
    const holdRead = deferred();
    const { db } = statefulRooms(row, { holdRead });
    _setSupabaseClientFactory(() => db);
    const gameServer = buildMockGameServer();
    gameServer.startGame.mockRejectedValueOnce(new Error('save failed'));
    _setGameServer(gameServer);
    const { clients, hostWs } = seatLobby(HOST_ID, false);

    const first = handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });
    const returnedWs = createMockWs();
    hostWs.readyState = 3;
    clients.set(HOST_ID, { ...clients.get(HOST_ID), ws: returnedWs });
    holdRead.resolve();
    await first;

    expect(gameServer.startGame.mock.calls[0][0].seats).toContainEqual(expect.objectContaining({ playerId: HOST_ID, isBot: false }));
    expect(msgOfType(returnedWs, 'error')).toMatchObject({ message: 'Failed to initialise game. Please try again.' });
    expect(hostWs.send).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'waiting', game_start_id: null });

    await handleStartGame({ ws: returnedWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });
    expect(msgOfType(returnedWs, 'lobby-starting')).not.toBeNull();
  });

  it('deals nothing when the host role moves to another player during the read', async () => {
    const row = hostRow(false);
    const holdRead = deferred();
    const { db, updates } = statefulRooms(row, { holdRead });
    _setSupabaseClientFactory(() => db);
    const gameServer = buildMockGameServer();
    _setGameServer(gameServer);
    const { clients, hostWs, friendWs } = seatLobby(HOST_ID, false);

    const starting = handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });
    Object.assign(row, { host_user_id: PLAYER1_ID });
    clients.get(HOST_ID).isHost = false;
    clients.get(PLAYER1_ID).isHost = true;
    holdRead.resolve();
    await starting;

    expect(gameServer.startGame).not.toHaveBeenCalled();
    expect(claimed(updates)).toBe(false);
    expect(row.status).toBe('waiting');
    expect(lastSent(hostWs)).toMatchObject({ type: 'error', code: 'HOST_ONLY' });
    expect(_startingRooms.has(ROOM_CODE)).toBe(false);

    await handleStartGame({ ws: friendWs, userId: PLAYER1_ID, isHost: true, roomCode: ROOM_CODE, clients });
    expect(gameServer.startGame).toHaveBeenCalledWith(expect.objectContaining({ hostPlayerId: PLAYER1_ID }), db);
    expect(row.status).toBe('starting');
  });

  it('releases the claim when the host leaves while the claim is in flight', async () => {
    const row = hostRow(false);
    const holdClaim = deferred();
    const { db } = statefulRooms(row, { holdClaim });
    _setSupabaseClientFactory(() => db);
    const gameServer = buildMockGameServer();
    _setGameServer(gameServer);
    const { clients, hostWs, friendWs } = seatLobby(HOST_ID, false);

    const starting = handleStartGame({ ws: hostWs, userId: HOST_ID, isHost: true, roomCode: ROOM_CODE, clients });
    await new Promise((resolve) => setImmediate(resolve));
    leave(clients, HOST_ID);
    holdClaim.resolve();
    await starting;

    expect(gameServer.startGame).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'waiting', game_start_id: null });
    expect(_startingRooms.has(ROOM_CODE)).toBe(false);
    expect(msgOfType(friendWs, 'lobby-starting')).toBeNull();
  });
});
