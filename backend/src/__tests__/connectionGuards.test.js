/**
 * Connection-handler guards (real ws clients against the attached game socket
 * server, with Supabase calls deferred so a test controls when each await in
 * the handler returns):
 *
 * 1. A socket that closes while the handler awaits auth never evicts the live
 *    socket that holds the seat.
 * 2. A socket that closes while the handler persists a seat reclaim is never
 *    registered, and the seat gets a hold.
 * 3. Two connections recovering the same game at once end with one game object.
 * 4. A failed room read closes with 4500; a missing room with 4004.
 */

const http      = require('http');
const express   = require('express');
const WebSocket = require('ws');
const { applyAsk } = require('../game/gameEngine');
const { buildPersistedSnapshot } = require('../game/gameState');

const ROOM_CODE = 'GUARDS';
const ROOM_ID   = 'room-id-guards';
const P1_KEY    = 'recovery-key-alice';
const P2_KEY    = 'recovery-key-bob';

function buildSupabaseMock() {
  const chain = {};
  const auth  = {};
  const mock  = { from: jest.fn(), auth, rpc: jest.fn() };
  mock.reset = () => {
    for (const name of ['select', 'eq', 'update', 'upsert', 'insert']) {
      chain[name] = jest.fn().mockReturnValue(chain);
    }
    chain.maybeSingle = jest.fn().mockResolvedValue({ data: null, error: null });
    chain.in = jest.fn();
    auth.getUser = jest.fn().mockResolvedValue({ data: { user: null }, error: 'no-user' });
    mock.from.mockReset().mockReturnValue(chain);
    mock.rpc.mockReset().mockResolvedValue({ data: null, error: null });
  };
  mock.chain = chain;
  mock.reset();
  return mock;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error('condition not met');
}

describe('connection-handler guards', () => {
  let httpServer;
  let gameWebSockets;
  let port;
  let supabaseMock;
  let gameSocketServer;
  let gameStore;
  let guestSessionStore;
  let setGameSpy;
  let persistGameState;
  let gs;
  let p1Token, p1Id, p2Token, p2Id;
  const openSockets = [];

  beforeAll((done) => {
    jest.resetModules();
    supabaseMock = buildSupabaseMock();
    const { _setSupabaseClient } = require('../db/supabase');
    _setSupabaseClient(supabaseMock);

    guestSessionStore = require('../sessions/guestSessionStore');
    const sess1 = guestSessionStore.createGuestSession('Alice');
    p1Token = sess1.token;
    p1Id    = sess1.session.sessionId;
    const sess2 = guestSessionStore.createGuestSession('Bob');
    p2Token = sess2.token;
    p2Id    = sess2.session.sessionId;

    gameStore  = require('../game/gameStore');
    // The server destructures setGame when it is required, so spy first.
    setGameSpy = jest.spyOn(gameStore, 'setGame');
    gameSocketServer = require('../game/gameSocketServer');
    ({ persistGameState } = require('../game/gameState'));

    const app = express();
    httpServer = http.createServer(app);
    gameWebSockets = gameSocketServer.attachGameSocketServer(httpServer);
    httpServer.listen(0, () => {
      port = httpServer.address().port;
      done();
    });
  });

  beforeEach(() => {
    supabaseMock.reset();
    gs = gameSocketServer.createGame({
      roomCode:    ROOM_CODE,
      roomId:      ROOM_ID,
      generation:  'bf64b965-de27-4b58-a55d-7419e477b240',
      variant:     'remove_7s',
      playerCount: 6,
      seats: [
        { seatIndex: 0, playerId: p1Id,    displayName: 'Alice', avatarId: null, teamId: 1, isBot: false, isGuest: true, guestRecoveryKey: P1_KEY },
        { seatIndex: 1, playerId: p2Id,    displayName: 'Bob',   avatarId: null, teamId: 2, isBot: false, isGuest: true, guestRecoveryKey: P2_KEY },
        { seatIndex: 2, playerId: 'bot-1', displayName: 'Bot1',  avatarId: null, teamId: 1, isBot: true,  isGuest: false },
        { seatIndex: 3, playerId: 'bot-2', displayName: 'Bot2',  avatarId: null, teamId: 2, isBot: true,  isGuest: false },
        { seatIndex: 4, playerId: 'bot-3', displayName: 'Bot3',  avatarId: null, teamId: 1, isBot: true,  isGuest: false },
        { seatIndex: 5, playerId: 'bot-4', displayName: 'Bot4',  avatarId: null, teamId: 2, isBot: true,  isGuest: false },
      ],
    });

    gs.hands.set(p1Id,    new Set(['1_s', '2_s', '3_s']));
    gs.hands.set(p2Id,    new Set(['4_s', '5_s', '6_s']));
    gs.hands.set('bot-1', new Set(['1_h', '2_h', '3_h']));
    gs.hands.set('bot-2', new Set(['4_h', '5_h', '6_h']));
    gs.hands.set('bot-3', new Set(['1_d', '2_d', '3_d']));
    gs.hands.set('bot-4', new Set(['4_d', '5_d', '6_d']));
    gs.currentTurnPlayerId = p2Id;
    gs.status = 'active';
    for (const pid of [p1Id, p2Id]) {
      const p = gs.players.find((x) => x.playerId === pid);
      p.isBot = false;
      delete p.botReplacedAt;
    }
    gameStore.setGame(ROOM_CODE, gs);
    gameSocketServer.cancelTurnTimer(ROOM_CODE);
    gameSocketServer.cancelBotTimer(ROOM_CODE);
    gameSocketServer._clearAllReconnectWindows();
    gameSocketServer._clearAllSeatHolds();
  });

  afterEach(async () => {
    for (const ws of openSockets.splice(0)) {
      try { ws.close(); } catch { /* already closed */ }
    }
    await sleep(50);
    gameSocketServer.cancelTurnTimer(ROOM_CODE);
    gameSocketServer.cancelBotTimer(ROOM_CODE);
  });

  afterAll((done) => {
    gameSocketServer.cancelTurnTimer(ROOM_CODE);
    gameSocketServer.cancelBotTimer(ROOM_CODE);
    gameSocketServer._clearAllReconnectWindows();
    gameSocketServer._clearAllSeatHolds();
    setGameSpy.mockRestore();
    gameStore._clearAll();
    guestSessionStore._clearStore();
    httpServer.close(done);
    jest.resetModules();
  });

  /** Open a socket and resolve once it is open, recording every frame except heartbeats. */
  function connect(query, roomCode = ROOM_CODE) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${port}/ws/game/${roomCode}?${query}`);
      const messages = [];
      const closed = new Promise((r) => ws.on('close', (code) => r(code)));
      openSockets.push(ws);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type !== 'heartbeat') messages.push(msg);
      });
      ws.on('error', reject);
      ws.on('open', () => resolve({ ws, messages, closed }));
    });
  }

  const player = (pid) => gs.players.find((p) => p.playerId === pid);

  test('broadcasts bot delays from 6 to 10 seconds and rejects values outside the range', async () => {
    const { ws, messages } = await connect(`token=${p1Token}`);
    const other = await connect(`token=${p2Token}`);
    await waitFor(() => [messages, other.messages].every(frames => frames.some(m => m.type === 'game_init')));

    for (const delayMs of [10_000, 6_000]) {
      const start = other.messages.length;
      ws.send(JSON.stringify({ type: 'set_bot_speed', delayMs }));
      await waitFor(() => other.messages.slice(start).some(m => m.type === 'game_state' && m.state.botDelayMs === delayMs));
    }

    for (const delayMs of [5_999, 10_001]) {
      const start = messages.length;
      ws.send(JSON.stringify({ type: 'set_bot_speed', delayMs }));
      await waitFor(() => messages.slice(start).some(m => m.code === 'INVALID_BOT_SPEED'));
      expect(gs.botDelayMs).toBe(6_000);
    }
  });

  test('a connection error during auth leaves the other room able to play a turn', async () => {
    gs.currentTurnPlayerId = p1Id;
    const firstRoom = 'OTHER1';
    const other = gameSocketServer.createGame({
      roomCode: firstRoom, roomId: 'room-id-other', variant: 'remove_7s',
      playerCount: 6, seats: gs.players.map(p => ({ ...p })),
    });

    const auth = deferred();
    try {
      const active = await connect(`token=${p1Token}`);
      await waitFor(() => active.messages.some(m => m.type === 'game_init'));
      const seated = await connect(`token=${p2Token}`, firstRoom);
      await waitFor(() => seated.messages.some(m => m.type === 'game_init'));

      supabaseMock.auth.getUser.mockImplementationOnce(() => auth.promise);
      const accepted = new Promise(resolve => gameWebSockets.once('connection', resolve));
      const joining = await connect('token=pending-auth', firstRoom);
      await waitFor(() => supabaseMock.auth.getUser.mock.calls.length > 0);
      (await accepted).emit('error', new Error('synthetic connection failure'));
      await joining.closed;

      active.ws.send(JSON.stringify({ type: 'ask_card', targetPlayerId: p2Id, cardId: '4_s' }));
      await waitFor(() => active.messages.some(m => m.type === 'ask_result' && m.success));
      expect(gs.hands.get(p1Id).has('4_s')).toBe(true);
      expect(gameStore.getGame(firstRoom)).toBe(other);
    } finally {
      auth.resolve({ data: { user: null }, error: 'no-user' });
      gameSocketServer.cancelTurnTimer(firstRoom);
      gameSocketServer.cancelBotTimer(firstRoom);
      gameStore.deleteGame(firstRoom);
    }
  });

  test('a socket that closes during auth never evicts the live socket', async () => {
    const b = await connect(`token=${p1Token}`);
    await waitFor(() => b.messages.some((m) => m.type === 'game_init'));
    const bServerSocket = gameStore.getConnection(ROOM_CODE, p1Id);
    expect(bServerSocket).toBeDefined();

    const auth = deferred();
    supabaseMock.auth.getUser.mockImplementationOnce(() => auth.promise);
    const late = await connect(`token=bogus&guestRecoveryKey=${P1_KEY}`);
    await waitFor(() => supabaseMock.auth.getUser.mock.calls.length === 1);

    late.ws.close();
    await late.closed;
    await sleep(50);
    auth.resolve({ data: { user: null }, error: 'no-user' });
    await sleep(100);

    expect(gameStore.getConnection(ROOM_CODE, p1Id) === bServerSocket).toBe(true);
    expect(b.messages.some((m) => m.type === 'closing')).toBe(false);
  });

  test('a socket that closes during auth never takes back a bot-flagged seat by recovery key', async () => {
    player(p1Id).isBot = true;

    const auth = deferred();
    supabaseMock.auth.getUser.mockImplementationOnce(() => auth.promise);
    const late = await connect(`token=bogus&guestRecoveryKey=${P1_KEY}`);
    await waitFor(() => supabaseMock.auth.getUser.mock.calls.length === 1);

    late.ws.close();
    await late.closed;
    await sleep(50);
    auth.resolve({ data: { user: null }, error: 'no-user' });
    await sleep(100);

    expect(player(p1Id).isBot).toBe(true);
    expect(gameStore.getConnection(ROOM_CODE, p1Id) === undefined).toBe(true);
  });

  test('a returning player takes the seat back from a temporary bot with no reconnect window', async () => {
    player(p1Id).isBot = true;
    expect(gameSocketServer._reconnectWindows.has(`${ROOM_CODE}:${p1Id}`)).toBe(false);

    const conn = await connect(`token=${p1Token}`);
    await waitFor(() => conn.messages.some((m) => m.type === 'game_init'));

    expect(player(p1Id).isBot).toBe(false);
    expect(player(p1Id).botReplacedAt).toBeUndefined();
    expect(conn.messages.find((m) => m.type === 'game_init').myPlayerId).toBe(p1Id);
  });

  test('a returning player whose seat a bot took permanently is still queued for reclaim', async () => {
    const disconnectStore = require('../game/disconnectStore');
    player(p1Id).isBot = true;
    player(p1Id).botReplacedAt = Date.now();

    try {
      const conn = await connect(`token=${p1Token}`);
      await waitFor(() => conn.messages.some((m) => m.type === 'reclaim_queued'));

      expect(player(p1Id).isBot).toBe(true);
      expect(disconnectStore.isInReclaimQueue(ROOM_CODE, p1Id)).toBe(true);
      expect(conn.messages.some((m) => m.type === 'game_init')).toBe(true);
      conn.ws.close();
      await conn.closed;
      await waitFor(() => !disconnectStore.isInReclaimQueue(ROOM_CODE, p1Id));
      expect(player(p1Id).isBot).toBe(true);
    } finally {
      disconnectStore.removeFromReclaimQueue(ROOM_CODE, p1Id);
    }
  });

  test('a socket that closes while a seat reclaim persists is not registered, and the seat is held', async () => {
    gameSocketServer._startReconnectWindow(gs, player(p1Id));
    expect(gameSocketServer._reconnectWindows.has(`${ROOM_CODE}:${p1Id}`)).toBe(true);

    await persistGameState(gs, supabaseMock);
    const persist = deferred();
    let saving = false;
    supabaseMock.rpc.mockImplementationOnce(() => {
      saving = true;
      return persist.promise;
    });
    const conn = await connect(`token=${p1Token}`);
    await waitFor(() => saving);

    conn.ws.close();
    await conn.closed;
    await sleep(50);
    persist.resolve({ data: null, error: null });
    await sleep(100);

    expect(gameStore.getConnection(ROOM_CODE, p1Id) === undefined).toBe(true);
    expect(gameSocketServer._seatHolds.has(`${ROOM_CODE}:${p1Id}`)).toBe(true);
  });

  /** Put p1 in a reconnect window and connect them; resolves once the reclaim persist is parked. */
  async function parkOnReclaimPersist() {
    gameSocketServer._startReconnectWindow(gs, player(p1Id));
    await persistGameState(gs, supabaseMock);
    const persist = deferred();
    let saving = false;
    supabaseMock.rpc.mockImplementationOnce(() => {
      saving = true;
      return persist.promise;
    });
    const conn = await connect(`token=${p1Token}`);
    await waitFor(() => saving);
    return { conn, persist };
  }

  test('a socket that closes during the reclaim persist is held at close time', async () => {
    const { conn, persist } = await parkOnReclaimPersist();

    conn.ws.close();
    await conn.closed;
    await sleep(50);

    expect(gameSocketServer._seatHolds.has(`${ROOM_CODE}:${p1Id}`)).toBe(true);
    persist.resolve({ data: null, error: null });
  });

  test('a superseding connection takes the seat once the reclaim commits', async () => {
    const { conn, persist } = await parkOnReclaimPersist();
    const live = await connect(`token=${p1Token}`);
    conn.ws.close();
    await conn.closed;
    expect(player(p1Id).isBot).toBe(true);
    expect(live.messages.some(m => m.type === 'game_init')).toBe(false);
    persist.resolve({ data: null, error: null });
    await waitFor(() => live.messages.some(m => m.type === 'game_init'));
    expect(gameSocketServer._seatHolds.has(`${ROOM_CODE}:${p1Id}`)).toBe(false);
    expect(gameStore.getConnection(ROOM_CODE, p1Id)).toBeDefined();
  });

  test('a failed reclaim closes the pending connection without announcing the seat or sending stale game_init', async () => {
    const observer = await connect(`token=${p2Token}`);
    await waitFor(() => observer.messages.some(m => m.type === 'game_init'));
    const { conn, persist } = await parkOnReclaimPersist();
    expect(player(p1Id).isBot).toBe(true);
    expect(observer.messages.some(m => m.type === 'player_reconnected')).toBe(false);
    persist.resolve({ error: new Error('save failed') });
    expect(await conn.closed).toBe(1011);
    expect(conn.messages.some(m => m.type === 'game_init')).toBe(false);
    expect(gameStore.getConnection(ROOM_CODE, p1Id)).toBeUndefined();
    expect(gameStore.getGame(ROOM_CODE)).toBeUndefined();
  });

  test('a socket that closes during the reclaim persist on its own turn leaves a turn timer running', async () => {
    gs.currentTurnPlayerId = p1Id;
    const { conn, persist } = await parkOnReclaimPersist();
    // The window's bot already moved, which cleared the human turn timer.
    gameSocketServer.cancelTurnTimer(ROOM_CODE);

    conn.ws.close();
    await conn.closed;
    await sleep(50);
    persist.resolve({ data: null, error: null });
    await sleep(100);

    expect(player(p1Id).isBot).toBe(false);
    expect(gameSocketServer._turnTimers.has(ROOM_CODE)).toBe(true);
  });

  test('a failed seat-name read leaves the saved game available for the next connection', async () => {
    Object.assign(player(p2Id), { displayName: 'Old Provider Name', isGuest: false, guestRecoveryKey: null });
    applyAsk(gs, p2Id, p1Id, '2_s');
    const row = { id: ROOM_ID, status: 'in_progress', game_state: buildPersistedSnapshot(gs) };
    gameStore.deleteGame(ROOM_CODE);
    supabaseMock.chain.maybeSingle.mockResolvedValue({ data: row, error: null });
    supabaseMock.chain.in
      .mockResolvedValueOnce({ data: null, error: { message: 'Service unavailable' } })
      .mockResolvedValueOnce({ data: [{ id: p2Id, display_name: 'Card Shark' }], error: null });

    const first = await connect(`token=${p1Token}`);
    await waitFor(() => first.messages.some(m => m.type === 'closing' || m.type === 'game_init'));
    expect(first.messages).toContainEqual(expect.objectContaining({ type: 'closing', code: 4500 }));
    expect(await first.closed).toBe(4500);
    expect(first.messages.some(m => m.type === 'game_init')).toBe(false);
    expect(gameStore.getGame(ROOM_CODE)).toBeUndefined();
    expect(supabaseMock.rpc).not.toHaveBeenCalled();

    const retry = await connect(`token=${p1Token}`);
    await waitFor(() => retry.messages.some(m => m.type === 'game_init'));
    const init = retry.messages.find(m => m.type === 'game_init');
    expect(init.players.find(p => p.playerId === p2Id).displayName).toBe('Card Shark');
    expect(init.gameState.lastMove).toContain('Card Shark asked Alice');
    expect(JSON.stringify(init)).not.toContain('Old Provider Name');
  });

  test('two connections recovering the game at once end with one game object', async () => {
    await persistGameState(gs, supabaseMock);
    const { p_checkpoint: snapshot, p_generation: generation } = supabaseMock.rpc.mock.calls[0][1];
    gameStore.deleteGame(ROOM_CODE);

    const read = deferred();
    supabaseMock.chain.maybeSingle
      .mockImplementationOnce(() => read.promise)
      .mockImplementationOnce(() => read.promise);
    setGameSpy.mockClear();
    const logSpy = jest.spyOn(console, 'log');
    // A restart loses every guest session, so both clients arrive with stale tokens.
    const sessions = new Map(guestSessionStore._getRawStore());
    guestSessionStore._clearStore();

    try {
      const a = await connect(`token=${p1Token}&guestRecoveryKey=${P1_KEY}`);
      const b = await connect(`token=${p2Token}&guestRecoveryKey=${P2_KEY}`);
      await waitFor(() => supabaseMock.chain.maybeSingle.mock.calls.length === 2);

      read.resolve({
        data: { id: ROOM_ID, status: 'in_progress', game_state: snapshot,
          game_generation: generation, game_sequence: 0, checkpoint_sequence: 0, game_updates: [] },
        error: null,
      });
      await waitFor(() => (
        a.messages.some((m) => m.type === 'game_init') &&
        b.messages.some((m) => m.type === 'game_init')
      ));

      expect(setGameSpy).toHaveBeenCalledTimes(1);
      const recoveredLogs = logSpy.mock.calls.filter(([line]) => String(line).includes('Recovered game state'));
      expect(recoveredLogs).toHaveLength(1);
      expect(supabaseMock.auth.getUser).not.toHaveBeenCalled();

      const aInit = a.messages.find((m) => m.type === 'game_init');
      const bInit = b.messages.find((m) => m.type === 'game_init');
      expect(aInit.myPlayerId).toBe(p1Id);
      expect([...aInit.myHand].sort()).toEqual(['1_s', '2_s', '3_s']);
      expect(bInit.myPlayerId).toBe(p2Id);
      expect([...bInit.myHand].sort()).toEqual(['4_s', '5_s', '6_s']);
    } finally {
      logSpy.mockRestore();
      for (const [token, session] of sessions) guestSessionStore._getRawStore().set(token, session);
    }
  });

  test('a lost final checkpoint reply restores one rematch window and keeps its deadline and live votes on reconnect', async () => {
    const rematches = require('../game/rematchStore');
    gs.currentTurnPlayerId = p1Id;
    gs.scores = { team1: 4, team2: 3 };
    for (const suit of ['low_c', 'high_c', 'low_d', 'high_d', 'low_h', 'high_h', 'high_s']) {
      gs.declaredSuits.set(suit, { teamId: 1, declaredBy: p1Id });
    }
    await persistGameState(gs, supabaseMock);
    let finalWrite;
    supabaseMock.rpc.mockImplementationOnce(async (procedure, write) => {
      expect(procedure).toBe('complete_game_update');
      finalWrite = write;
      throw new Error('lost completion response');
    });
    await gameSocketServer.handleForcedFailedDeclaration(ROOM_CODE, p1Id, 'low_s');
    expect(gameStore.getGame(ROOM_CODE)).toBeUndefined();
    const row = {
      id: ROOM_ID, status: 'completed', game_state: finalWrite.p_checkpoint,
      game_generation: finalWrite.p_generation, game_sequence: finalWrite.p_sequence,
      checkpoint_sequence: finalWrite.p_sequence, game_updates: [],
    };
    supabaseMock.chain.maybeSingle.mockResolvedValue({ data: row, error: null });
    try {
      expect(rematches.hasRematch(ROOM_CODE)).toBe(false);

      const first = await connect(`token=${p1Token}`);
      await waitFor(() => first.messages.some(m => m.type === 'rematch_vote_update'));
      const window = row.game_state.rematchWindow;
      expect(first.messages.find(m => m.type === 'rematch_vote_update')).toMatchObject(window);
      first.ws.send(JSON.stringify({ type: 'rematch_vote', vote: false }));
      await waitFor(() => rematches.getVoteSummary(ROOM_CODE)?.noCount === 1);
      const second = await connect(`token=${p2Token}`);
      await waitFor(() => second.messages.some(m => m.type === 'rematch_vote_update'));
      expect(second.messages.find(m => m.type === 'rematch_vote_update')).toMatchObject({ ...window, noCount: 1 });
      expect(supabaseMock.rpc.mock.calls.map(([name]) => name)).toEqual(['save_game_update', 'complete_game_update']);
    } finally {
      rematches.clearRematch(ROOM_CODE);
    }
  });

  test('a guest whose seat a bot finished gets the receipt on the results reconnect', async () => {
    gs.status = 'completed';
    Object.assign(player(p2Id), { isBot: true, botReplacedAt: 1 });
    supabaseMock.chain.not = jest.fn().mockReturnValue(supabaseMock.chain);
    supabaseMock.chain.is = jest.fn().mockResolvedValue({
      data: [{ seat_player_id: p2Id, receipt: 'held-seat-receipt' }], error: null,
    });

    const conn = await connect(`token=${p2Token}`);
    await waitFor(() => conn.messages.some(m => m.type === 'reward_receipt'));

    expect(conn.messages).toContainEqual({ type: 'reward_receipt', receipt: 'held-seat-receipt' });
    expect(supabaseMock.from).toHaveBeenCalledWith('reward_finishes');
  });

  test('a failed room read closes with 4500', async () => {
    gameStore.deleteGame(ROOM_CODE);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    supabaseMock.chain.maybeSingle.mockResolvedValueOnce({ data: null, error: { message: 'x' } });

    const conn = await connect(`token=${p1Token}`);
    await conn.closed;
    errorSpy.mockRestore();

    expect(conn.messages).toContainEqual(expect.objectContaining({ type: 'error', code: 'SERVER_ERROR' }));
    expect(conn.messages).toContainEqual(expect.objectContaining({ type: 'closing', code: 4500 }));
  });

  test('a read that finds no room closes with 4004', async () => {
    gameStore.deleteGame(ROOM_CODE);
    supabaseMock.chain.maybeSingle.mockResolvedValueOnce({ data: null, error: null });

    const conn = await connect(`token=${p1Token}`);
    await conn.closed;

    expect(conn.messages).toContainEqual(expect.objectContaining({ type: 'closing', code: 4004 }));
  });
});
