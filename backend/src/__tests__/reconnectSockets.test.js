/**
 * Reconnect behaviour at the WebSocket layer (real ws clients against the
 * attached game socket server):
 *
 * 1. A second socket for the same player supersedes the first (4006) and the
 *    stale socket's close must not remove the live one or bot-flag the seat.
 * 2. Connecting resumes a live turn timer instead of restarting it.
 * 3. An eliminated player who reconnects after the window gets the seat back
 *    immediately (a turn-boundary reclaim would never fire for them).
 * 4. Closing the registered socket holds the seat instead of starting the
 *    disconnect flow, and reconnecting cancels the hold.
 */

const http      = require('http');
const express   = require('express');
const WebSocket = require('ws');

const ROOM_CODE = 'RECONN';

function buildSupabaseMock() {
  const chain = {};
  chain.select      = jest.fn().mockReturnValue(chain);
  chain.eq          = jest.fn().mockReturnValue(chain);
  chain.update      = jest.fn().mockReturnValue(chain);
  chain.upsert      = jest.fn().mockReturnValue(chain);
  chain.insert      = jest.fn().mockReturnValue(chain);
  chain.maybeSingle = jest.fn().mockResolvedValue({
    data:  { id: 'room-id-reconn', code: ROOM_CODE, status: 'in_progress' },
    error: null,
  });
  return {
    from: jest.fn().mockReturnValue(chain),
    auth: { getUser: jest.fn().mockResolvedValue({ data: { user: null }, error: 'no-user' }) },
    rpc:  jest.fn().mockResolvedValue({ data: null, error: null }),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('reconnect sockets', () => {
  let httpServer;
  let port;
  let gameSocketServer;
  let gameStore;
  let guestSessionStore;
  let gs, db, persistGameState;
  let p1Token, p1Id, p2Token, p2Id;
  const openSockets = [];

  beforeAll((done) => {
    jest.resetModules();
    const { _setSupabaseClient } = require('../db/supabase');
    db = buildSupabaseMock();
    _setSupabaseClient(db);

    guestSessionStore = require('../sessions/guestSessionStore');
    const sess1 = guestSessionStore.createGuestSession('Alice');
    p1Token = sess1.token;
    p1Id    = sess1.session.sessionId;
    const sess2 = guestSessionStore.createGuestSession('Bob');
    p2Token = sess2.token;
    p2Id    = sess2.session.sessionId;

    gameSocketServer = require('../game/gameSocketServer');
    gameStore        = require('../game/gameStore');

    ({ persistGameState } = require('../game/gameState'));

    const app = express();
    httpServer = http.createServer(app);
    gameSocketServer.attachGameSocketServer(httpServer);
    httpServer.listen(0, () => {
      port = httpServer.address().port;
      done();
    });
  });

  beforeEach(async () => {
    gs = gameSocketServer.createGame({
      roomCode:    ROOM_CODE,
      roomId:      'room-id-reconn',
      variant:     'remove_7s',
      playerCount: 6,
      seats: [
        { seatIndex: 0, playerId: p1Id,    displayName: 'Alice', avatarId: null, teamId: 1, isBot: false, isGuest: true  },
        { seatIndex: 1, playerId: p2Id,    displayName: 'Bob',   avatarId: null, teamId: 2, isBot: false, isGuest: true  },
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
    await persistGameState(gs, db);
    db.rpc.mockClear();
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
    gameSocketServer._cancelAskHandoff(gs);
    gameSocketServer.cancelBotTimer(ROOM_CODE);
  });

  afterAll((done) => {
    gameSocketServer.cancelTurnTimer(ROOM_CODE);
    gameSocketServer._clearAllReconnectWindows();
    gameSocketServer._clearAllSeatHolds();
    gameStore._clearAll();
    guestSessionStore._clearStore();
    httpServer.close(done);
    jest.resetModules();
  });

  /** Open a player socket, recording every frame, and resolve once game_init arrives. */
  function openPlayer(token) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${port}/ws/game/${ROOM_CODE}?token=${token}`);
      const messages = [];
      const closed = new Promise((r) => ws.on('close', (code) => r(code)));
      openSockets.push(ws);
      const timer = setTimeout(() => reject(new Error('no game_init')), 5000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        messages.push(msg);
        if (msg.type === 'game_init') {
          clearTimeout(timer);
          resolve({ ws, messages, closed });
        }
      });
      ws.on('error', reject);
    });
  }

  const player = (pid) => gs.players.find((p) => p.playerId === pid);

  async function _disconnect(socket, playerId) {
    const closed = new Promise(resolve => gameStore.getConnection(ROOM_CODE, playerId).once('close', resolve));
    socket.ws.close();
    await Promise.all([socket.closed, closed]);
  }

  test('a second socket for the same player supersedes the first without bot-flagging the seat', async () => {
    const first  = await openPlayer(p1Token);
    const second = await openPlayer(p1Token);

    expect(await first.closed).toBe(4006);
    await sleep(100); // let the stale socket's server-side close handler run

    expect(player(p1Id).isBot).toBe(false);
    expect(gameSocketServer._reconnectWindows.has(`${ROOM_CODE}:${p1Id}`)).toBe(false);
    expect(gameStore.getConnection(ROOM_CODE, p1Id)).toBeDefined();
    expect(second.messages.some((m) => m.type === 'player_disconnected')).toBe(false);
    expect(second.ws.readyState).toBe(WebSocket.OPEN);
  });

  test('connecting resumes the live turn timer instead of restarting it', async () => {
    await openPlayer(p1Token); // p1's turn: starts the 60 s human turn timer
    const { expiresAt } = gameSocketServer._turnTimers.get(ROOM_CODE);

    await sleep(50);
    const p2 = await openPlayer(p2Token);
    await sleep(100);

    expect(gameSocketServer._turnTimers.get(ROOM_CODE).expiresAt).toBe(expiresAt);
    const resent = p2.messages.find((m) => m.type === 'turn_timer');
    expect(resent).toMatchObject({ playerId: p1Id, expiresAt });
  });

  test('an eliminated player reconnecting after the window reclaims the seat immediately', async () => {
    const p2 = player(p2Id);
    p2.isBot = true;
    p2.botReplacedAt = Date.now() - 1000;
    gs.hands.set(p2Id, new Set());

    const conn = await openPlayer(p2Token);
    await sleep(100);

    expect(p2.isBot).toBe(false);
    expect(p2.botReplacedAt).toBeUndefined();
    expect(conn.messages.some((m) => m.type === 'reclaim_queued')).toBe(false);
  });

  test('closing the registered socket holds the seat, and reconnecting cancels the hold', async () => {
    const p2 = await openPlayer(p2Token);
    const p1 = await openPlayer(p1Token);
    const logSpy = jest.spyOn(console, 'log');

    p1.ws.close();
    await p1.closed;
    await sleep(200);

    expect(logSpy.mock.calls.some(([line]) => String(line).includes(`${p1Id} disconnected`) && String(line).includes('seat held'))).toBe(true);
    logSpy.mockRestore();

    expect(gameSocketServer._seatHolds.has(`${ROOM_CODE}:${p1Id}`)).toBe(true);
    expect(player(p1Id).isBot).toBe(false);
    expect(p2.messages.some((m) => m.type === 'player_disconnected')).toBe(false);

    await openPlayer(p1Token);

    expect(gameSocketServer._seatHolds.size).toBe(0);
    expect(player(p1Id).isBot).toBe(false);
  });
  test('an approved rematch looks for a new host when the host closes the results or never comes back to them', async () => {
    const delays = jest.spyOn(global, 'setTimeout');
    const handOver = () => delays.mock.calls.filter(([, ms]) => ms === 10_000).at(-1)?.[0]();
    const alice = await openPlayer(p1Token);
    const bob = await openPlayer(p2Token);
    Object.assign(gs, { status: 'completed', rematchWindow: { roundId: 'round', expiresAt: Date.now() + 60_000 } });
    gameSocketServer._openRematchVote(gs);
    db.rpc.mockResolvedValueOnce({ data: true });
    await gameSocketServer.handleRematchVote(ROOM_CODE, p2Id, true, bob.ws);
    expect(handOver()).toBeUndefined();
    await _disconnect(alice, p1Id);
    handOver();
    await sleep(50);
    expect(bob.messages.at(-1)).toMatchObject({ type: 'rematch_vote_update', hostPlayerId: p2Id });

    // After a restart the saved results still name the old host.
    await _disconnect(bob, p2Id);
    delays.mockClear();
    gameStore.setGame(ROOM_CODE, { ...gs, hostPlayerId: p1Id });
    const back = await openPlayer(p2Token);
    await sleep(50);
    expect(back.messages.at(-1)).toMatchObject({ type: 'rematch_vote_update', hostPlayerId: p1Id });
    handOver();
    await sleep(50);
    expect(back.messages.at(-1)).toMatchObject({ type: 'rematch_vote_update', hostPlayerId: p2Id });
    delays.mockRestore();
  });

  test('a seat stays marked until its player comes to the game', async () => {
    expect(player(p1Id).neverJoined).toBe(true);
    expect(player('bot-1')).not.toHaveProperty('neverJoined');
    const alice = await openPlayer(p1Token);
    expect(player(p1Id)).not.toHaveProperty('neverJoined');
    await _disconnect(alice, p1Id);
    expect(player(p1Id)).not.toHaveProperty('neverJoined');
    expect(player(p2Id).neverJoined).toBe(true);
    expect(JSON.stringify(alice.messages)).not.toContain('neverJoined');
  });

  test('abandoning the active host seat keeps its hand, changes host and blocks guest recovery', async () => {
    const first = await openPlayer(p1Token);
    const other = await openPlayer(p2Token);
    const hand = new Set(gs.hands.get(p1Id));
    gs.botDelayMs = 100;
    const botMove = new Promise(resolve => {
      other.ws.on('message', raw => {
        const frame = JSON.parse(raw);
        if (frame.type === 'ask_result' || frame.type === 'declaration_result') resolve(frame.askerId ?? frame.declarerId);
      });
    });
    player(p1Id).guestRecoveryKey = 'former-seat-key';
    const movesBeforeAbandon = gs.moveHistory.length;
    first.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await first.closed).toBe(4014);
    expect(gs.hostPlayerId).toBe(p2Id);
    expect(gs.hands.get(p1Id)).toEqual(hand);
    expect(player(p1Id)).toMatchObject({ isBot: true, abandoned: true, movesBeforeAbandon });
    expect(gameSocketServer._seatHolds.size).toBe(0);
    expect(gameSocketServer._turnTimers.has(ROOM_CODE)).toBe(false);
    expect(other.messages).toContainEqual(expect.objectContaining({
      type: 'game_players', players: expect.arrayContaining([expect.objectContaining({ playerId: p1Id, isBot: true })]),
    }));
    expect(db.rpc).toHaveBeenCalledWith('save_game_update', expect.objectContaining({
      p_checkpoint: expect.objectContaining({ hostPlayerId: p2Id, status: 'active' }),
    }));
    expect(await botMove).toBe(p1Id);
    for (const credentials of ['token=' + p1Token, 'guestRecoveryKey=former-seat-key']) {
      const returning = new WebSocket(`ws://localhost:${port}/ws/game/${ROOM_CODE}?${credentials}`);
      const frames = [];
      returning.on('message', raw => frames.push(JSON.parse(raw)));
      expect(await new Promise(resolve => returning.once('close', resolve))).toBe(4014);
      expect(frames.some(frame => frame.type === 'game_init')).toBe(false);
    }
  });

  test.each(['seat hold', 'reconnect window'])('the remaining player can return as host during a %s', async phase => {
    const host = await openPlayer(p1Token);
    const other = await openPlayer(p2Token);
    await _disconnect(other, p2Id);
    expect(gameSocketServer._seatHolds.has(`${ROOM_CODE}:${p2Id}`)).toBe(true);
    if (phase === 'reconnect window') {
      gameSocketServer._cancelSeatHold(ROOM_CODE, p2Id);
      gameSocketServer._startReconnectWindow(gs, player(p2Id));
      expect(player(p2Id).isBot).toBe(true);
    }
    host.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await host.closed).toBe(4014);
    expect(gs.status).toBe('active');
    expect(gs.hostPlayerId).toBe(p2Id);
    await openPlayer(p2Token);
    expect(player(p2Id).isBot).toBe(false);
    expect(player(p1Id)).toMatchObject({ isBot: true, abandoned: true });
  });

  test('a connected player gets the host role ahead of a held seat', async () => {
    const third = guestSessionStore.createGuestSession('Carol');
    const thirdId = third.session.sessionId;
    Object.assign(player('bot-1'), { playerId: thirdId, isBot: false, isGuest: true });
    gs.hands.set(thirdId, gs.hands.get('bot-1'));
    gs.hands.delete('bot-1');
    const host = await openPlayer(p1Token);
    await openPlayer(p2Token);
    const offline = await openPlayer(third.token);
    await _disconnect(offline, thirdId);
    expect(gameSocketServer._seatHolds.has(`${ROOM_CODE}:${thirdId}`)).toBe(true);
    host.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await host.closed).toBe(4014);
    expect(gs.hostPlayerId).toBe(p2Id);
  });

  test('an expired offline seat does not keep the room open', async () => {
    const host = await openPlayer(p1Token);
    Object.assign(player(p2Id), { isBot: true, botReplacedAt: Date.now() - 1000 });
    host.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await host.closed).toBe(4014);
    expect(gs.status).toBe('abandoned');
  });

  test('the bot resolves a pending turn choice when the chooser abandons', async () => {
    const host = await openPlayer(p1Token);
    const other = await openPlayer(p2Token);
    gameSocketServer.startPostDeclarationTimer(ROOM_CODE, p1Id, [p1Id, 'bot-1']);
    const selected = new Promise(resolve => other.ws.on('message', raw => {
      const frame = JSON.parse(raw);
      if (frame.type === 'post_declaration_turn_selected') resolve(frame);
    }));
    host.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await host.closed).toBe(4014);
    expect(await selected).toMatchObject({ chooserId: p1Id, selectedPlayerId: p1Id });
    expect(gameSocketServer._postDeclarationTimers.has(ROOM_CODE)).toBe(false);
  });

  test('a second tab cannot take back the seat during an abandonment save', async () => {
    const host = await openPlayer(p1Token);
    await openPlayer(p2Token);
    let finishSave;
    const saving = new Promise(resolve => db.rpc.mockImplementationOnce(() => {
      resolve();
      return new Promise(done => { finishSave = () => done({ error: null }); });
    }));
    host.ws.send(JSON.stringify({ type: 'abandon_game' }));
    await saving;
    const retry = new WebSocket(`ws://localhost:${port}/ws/game/${ROOM_CODE}?token=${p1Token}`);
    const frames = [];
    retry.on('message', raw => frames.push(JSON.parse(raw)));
    try {
      expect(await new Promise(resolve => retry.once('close', resolve))).toBe(1011);
      expect(frames.some(frame => frame.type === 'game_init')).toBe(false);
    } finally {
      finishSave();
    }
    expect(await host.closed).toBe(4014);
    expect(gs.hostPlayerId).toBe(p2Id);
  });

  test('a non-host leaves the turn and host intact, and the last human immediately ends the room', async () => {
    const first = await openPlayer(p1Token);
    const other = await openPlayer(p2Token);
    const turn = gameSocketServer._turnTimers.get(ROOM_CODE);
    other.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await other.closed).toBe(4014);
    expect(gs.hostPlayerId).toBe(p1Id);
    expect(gameSocketServer._turnTimers.get(ROOM_CODE)).toBe(turn);
    first.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await first.closed).toBe(4014);
    expect(gs.status).toBe('abandoned');
    expect(gameStore.getGame(ROOM_CODE)).toBeUndefined();
    expect(db.rpc).toHaveBeenCalledWith('save_game_update', expect.objectContaining({
      p_status: 'abandoned', p_checkpoint: expect.objectContaining({ lastMove: 'The last player left the game.' }),
    }));
    expect(gameSocketServer._turnTimers.has(ROOM_CODE)).toBe(false);
  });

  test('the room closes once when the last queued returning player leaves', async () => {
    for (const pid of [p1Id, p2Id]) Object.assign(player(pid), { isBot: true, botReplacedAt: Date.now() - 1000 });
    gs.currentTurnPlayerId = 'bot-1';
    gs.botDelayMs = 60_000;
    const first = await openPlayer(p1Token);
    const second = await openPlayer(p2Token);
    expect(first.messages).toContainEqual({ type: 'reclaim_queued', playerId: p1Id });
    expect(second.messages).toContainEqual({ type: 'reclaim_queued', playerId: p2Id });

    await _disconnect(first, p1Id);
    await sleep(100);
    expect(gameStore.getGame(ROOM_CODE)).toBe(gs);
    expect(gs.status).toBe('active');
    expect(second.messages.some((m) => m.type === 'room_dissolved')).toBe(false);

    await _disconnect(second, p2Id);
    await sleep(100);
    expect(gameStore.getGame(ROOM_CODE)).toBeUndefined();
    expect(db.rpc.mock.calls.filter(([, write]) => write?.p_status === 'abandoned')).toHaveLength(1);
  });

  describe('a return inside the last open window while an abandon check waits behind a save', () => {
    const p2Key = () => `${ROOM_CODE}:${p2Id}`;
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    async function until(check) {
      for (let i = 0; i < 500 && !check(); i += 1) await tick();
      expect(check()).toBe(true);
    }
    const abandonedSaves = () => db.rpc.mock.calls.filter(([, write]) => write?.p_status === 'abandoned');

    let release;
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      gs.currentTurnPlayerId = 'bot-1';
      gs.botDelayMs = 10 * gameSocketServer.RECONNECT_WINDOW_MS;
      gameSocketServer._startReconnectWindow(gs, player(p1Id));
      jest.advanceTimersByTime(100);
      gameSocketServer._startReconnectWindow(gs, player(p2Id));
      // p1's expiry save stays in flight, so the abandon check it queues waits behind it.
      db.rpc.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ error: null }); }));
      jest.advanceTimersByTime(gameSocketServer.RECONNECT_WINDOW_MS - 100);
      expect(player(p1Id).botReplacedAt).toBeDefined();
    });

    afterEach(() => {
      db.rpc.mockResolvedValue({ data: null, error: null });
      jest.useRealTimers();
    });

    function returnP2() {
      const ws = new WebSocket(`ws://localhost:${port}/ws/game/${ROOM_CODE}?token=${p2Token}`);
      openSockets.push(ws);
      const messages = [];
      ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
      const closed = new Promise((resolve) => ws.on('close', resolve));
      return { ws, messages, closed };
    }

    test('keeps the room and gives the player the seat', async () => {
      const p2 = returnP2();
      await until(() => !gameSocketServer._reconnectWindows.has(p2Key()));
      release();
      await until(() => p2.messages.some((m) => m.type === 'game_init') || p2.ws.readyState === WebSocket.CLOSED);

      expect(gameStore.getGame(ROOM_CODE)).toBe(gs);
      expect(gs.status).toBe('active');
      expect(player(p2Id).isBot).toBe(false);
      expect(p2.messages.some((m) => m.type === 'room_dissolved')).toBe(false);
      expect(abandonedSaves()).toHaveLength(0);
      expect(gameSocketServer._pendingReclaims.size).toBe(0);
    });

    test('a socket closed mid-reclaim leaves nothing that keeps an empty room open', async () => {
      const p2 = returnP2();
      await until(() => !gameSocketServer._reconnectWindows.has(p2Key()) && p2.ws.readyState === WebSocket.OPEN);
      p2.ws.close();
      await p2.closed;
      await until(() => gameSocketServer._seatHolds.has(p2Key()));
      release();
      await until(() => player(p2Id).isBot === false);
      expect(gameStore.getGame(ROOM_CODE)).toBe(gs);

      await jest.advanceTimersByTimeAsync(gameSocketServer.SEAT_HOLD_MS);
      await jest.advanceTimersByTimeAsync(gameSocketServer.RECONNECT_WINDOW_MS);
      await until(() => !gameStore.getGame(ROOM_CODE));
      expect(abandonedSaves()).toHaveLength(1);
    });

    test('a failed reclaim save leaves nothing that keeps an empty room open', async () => {
      const p2 = returnP2();
      await until(() => !gameSocketServer._reconnectWindows.has(p2Key()));
      // Only the reclaim saves after the held write; the abandon check must not reach a save.
      db.rpc.mockResolvedValue({ data: null, error: new Error('save failed') });
      release();
      await p2.closed;

      expect(gameStore.getGame(ROOM_CODE)).toBeUndefined();
      expect(abandonedSaves()).toHaveLength(0);
      expect(gameSocketServer._pendingReclaims.size).toBe(0);
    });
  });

  describe('a finished game nobody is watching', () => {
    beforeEach(() => Object.assign(gs, { status: 'completed', winner: 1 }));
    afterEach(() => require('../game/rematchStore').clearRematch(ROOM_CODE));

    test.each([
      ['expired', { roundId: 'round', expiresAt: Date.now() - 1 }],
      ['absent', undefined],
    ])('leaves memory with its last reader when the ballot is %s', async (_name, rematchWindow) => {
      gs.rematchWindow = rematchWindow;
      const p1 = await openPlayer(p1Token);
      const p2 = await openPlayer(p2Token);
      await _disconnect(p1, p1Id);
      expect(gameStore.getGame(ROOM_CODE)).toBe(gs);
      await _disconnect(p2, p2Id);
      expect(gameStore.getGameCount()).toBe(0);
      expect(gameStore.getRoomConnections(ROOM_CODE).size).toBe(0);
    });

    test('stays while its ballot is running', async () => {
      gs.rematchWindow = { roundId: 'round', expiresAt: Date.now() + 60_000 };
      const p1 = await openPlayer(p1Token);
      await _disconnect(p1, p1Id);
      expect(gameStore.getGame(ROOM_CODE)).toBe(gs);
    });
  });

});
