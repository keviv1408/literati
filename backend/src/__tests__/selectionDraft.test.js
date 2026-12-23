'use strict';

/**
 * The active player's private selection draft: one per player and turn.
 * Only the latest intent may run when the turn clock expires.
 */

const http = require('http');
const WebSocket = require('ws');

const mockCompleteBotFromPartial = jest.fn();

jest.mock('../game/botLogic', () => ({
  ...jest.requireActual('../game/botLogic'),
  completeBotFromPartial: (...args) => mockCompleteBotFromPartial(...args),
}));

jest.mock('../db/supabase', () => ({
  getSupabaseClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    }),
    rpc: async () => ({ error: null }),
    auth: { getUser: async () => ({ data: null, error: new Error('mock') }) },
  }),
}));

const {
  attachGameSocketServer,
  scheduleTurnTimerIfNeeded,
  cancelTurnTimer,
  handlePartialSelection,
  handleDeclareSelecting,
  handleChooseNextTurn,
  startPostDeclarationTimer,
  executeTimedOutTurn,
  createGame,
  _turnTimers,
  _declarationPhaseStarted,
} = require('../game/gameSocketServer');
const { setGame, getGame, registerConnection, removeConnection, _clearAll: clearGames } = require('../game/gameStore');
const { createGameState, serializePublicState } = require('../game/gameState');
const { getPartialSelection, _clearAll: clearDrafts } = require('../game/partialSelectionStore');
const guestSessionStore = require('../sessions/guestSessionStore');
const { viewFor } = require('../safety/views');

const ROOM = 'DRAFT1';

beforeEach(() => {
  mockCompleteBotFromPartial.mockImplementation(jest.requireActual('../game/botLogic').completeBotFromPartial);
});

function _makeGame() {
  const seats = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((playerId, seatIndex) => ({
    seatIndex, playerId, displayName: playerId, avatarId: null,
    teamId: seatIndex % 2 === 0 ? 1 : 2, isBot: false, isGuest: false,
  }));
  const gs = createGameState({ roomCode: ROOM, roomId: 'room-draft', variant: 'remove_7s', playerCount: 6, seats });
  gs.hands.set('p1', new Set(['1_h', '2_h', '9_s']));
  gs.hands.set('p2', new Set(['3_h', '8_s']));
  gs.hands.set('p3', new Set(['4_h', '5_h']));
  gs.hands.set('p4', new Set(['6_h', '10_s']));
  gs.hands.set('p5', new Set(['11_s']));
  gs.hands.set('p6', new Set(['12_s', '13_s']));
  gs.status = 'active';
  gs.currentTurnPlayerId = 'p1';
  return gs;
}

function _mockWs() {
  return { readyState: 1, send: jest.fn() };
}

function _askedCards(gs) {
  return gs.moveHistory.filter(move => move.type === 'ask').map(move => move.cardId);
}

function _frames(ws, type) {
  return ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(frame => frame.type === type);
}

afterEach(() => {
  cancelTurnTimer(ROOM);
  _declarationPhaseStarted.clear();
  for (const id of ['p1', 'p2', 'p3']) removeConnection(ROOM, id);
  clearDrafts();
  mockCompleteBotFromPartial.mockReset();
});

describe('selection draft with a fake clock', () => {
  let gs;

  beforeEach(() => {
    jest.useFakeTimers();
    gs = _makeGame();
    setGame(ROOM, gs);
    registerConnection(ROOM, 'p1', _mockWs());
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function _expireTurn() {
    scheduleTurnTimerIfNeeded(gs);
    await jest.advanceTimersByTimeAsync(60_000);
  }

  it('switching from an ask to a declaration replaces the ask draft', async () => {
    handlePartialSelection(ROOM, 'p1', 'ask', 'high_s', '8_s');
    handleDeclareSelecting(ROOM, 'p1', 'low_h');

    await _expireTurn();

    expect(_askedCards(gs)).not.toContain('8_s');
    expect(gs.moveHistory.at(-1)).toMatchObject({ type: 'declaration', declarerId: 'p1', halfSuitId: 'low_h' });
  });

  it('a cleared ask leaves no draft for the timeout move', async () => {
    mockCompleteBotFromPartial.mockReturnValue({ action: 'pass' });
    handlePartialSelection(ROOM, 'p1', 'ask', 'high_s', '8_s');
    handlePartialSelection(ROOM, 'p1');

    await _expireTurn();

    expect(mockCompleteBotFromPartial).toHaveBeenCalledWith(gs, 'p1', null);
  });

  it('ignores updates and clears stamped for an older turn', () => {
    gs.moveHistory.push({ type: 'ask' });
    const current = serializePublicState(gs, viewFor('viewer', gs.players)).moveCount;
    expect(current).toBe(1);

    handlePartialSelection(ROOM, 'p1', 'ask', 'high_s', '8_s', undefined, current - 1);
    expect(getPartialSelection(ROOM, 'p1')).toBeNull();

    handlePartialSelection(ROOM, 'p1', 'ask', 'high_s', '8_s', undefined, current);
    handleDeclareSelecting(ROOM, 'p1', 'low_h', current - 1);
    handlePartialSelection(ROOM, 'p1', undefined, undefined, undefined, undefined, current - 1);
    expect(getPartialSelection(ROOM, 'p1')).toEqual({ flow: 'ask', halfSuitId: 'high_s', cardId: '8_s' });
  });

  it('ignores a draft for a set the player cannot ask or declare in', () => {
    gs.declaredSuits.set('high_s', { teamId: 2, declaredBy: 'p2' });
    scheduleTurnTimerIfNeeded(gs);
    for (const halfSuitId of ['no_such_set', 'high_s', 'low_d']) {
      handleDeclareSelecting(ROOM, 'p1', halfSuitId);
      handlePartialSelection(ROOM, 'p1', 'ask', halfSuitId);
      handlePartialSelection(ROOM, 'p1', 'declare', halfSuitId, undefined, { '8_s': 'p1' });
    }
    expect(getPartialSelection(ROOM, 'p1')).toBeNull();
    expect(_declarationPhaseStarted.has(ROOM)).toBe(false);

    handleDeclareSelecting(ROOM, 'p1', 'low_h');
    handleDeclareSelecting(ROOM, 'p1', 'low_d');
    expect(getPartialSelection(ROOM, 'p1')).toEqual({ flow: 'declare', halfSuitId: 'low_h' });
  });

  it('drops the draft when the turn changes without a move', async () => {
    handleDeclareSelecting(ROOM, 'p1', 'low_h');
    startPostDeclarationTimer(ROOM, 'p1', ['p1', 'p3', 'p5']);
    await handleChooseNextTurn(ROOM, 'p1', 'p3', null);
    expect(getGame(ROOM).currentTurnPlayerId).toBe('p3');
    expect(getPartialSelection(ROOM, 'p1')).toBeNull();
  });
});

describe('declaration clock with a fake clock', () => {
  let gs;
  let ws;

  beforeEach(() => {
    jest.useFakeTimers();
    gs = _makeGame();
    setGame(ROOM, gs);
    ws = _mockWs();
    registerConnection(ROOM, 'p1', ws);
    scheduleTurnTimerIfNeeded(gs);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('picking a suit with 5 s left grants 120 s once; edits, cancel and reopen keep that deadline', async () => {
    await jest.advanceTimersByTimeAsync(55_000);

    handleDeclareSelecting(ROOM, 'p1', 'low_h');
    const deadline = _turnTimers.get(ROOM).expiresAt;
    expect(deadline).toBe(Date.now() + 120_000);

    await jest.advanceTimersByTimeAsync(20_000);
    handleDeclareSelecting(ROOM, 'p1', 'high_s');
    handlePartialSelection(ROOM, 'p1', 'declare', 'low_h', undefined, { '3_h': 'p3' });
    handleDeclareSelecting(ROOM, 'p1', null);
    handleDeclareSelecting(ROOM, 'p1', 'low_h');

    expect(_turnTimers.get(ROOM).expiresAt).toBe(deadline);
    expect(_frames(ws, 'declaration_timer')).toEqual([
      { type: 'declaration_timer', playerId: 'p1', durationMs: 120_000, expiresAt: deadline },
    ]);

    await jest.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(gs.moveHistory).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(gs.moveHistory).toHaveLength(1);
    expect(gs.moveHistory[0]).toMatchObject({ type: 'declaration', declarerId: 'p1', halfSuitId: 'low_h', timedOut: true });

    await jest.advanceTimersByTimeAsync(30_000);
    expect(_frames(ws, 'bot_takeover').filter(frame => frame.playerId === 'p1')).toHaveLength(1);
    expect(gs.moveHistory.filter(move => move.declarerId === 'p1' || move.askerId === 'p1')).toHaveLength(1);
  });

  it('an older client editing its assignment 20 s later does not move the deadline', async () => {
    handlePartialSelection(ROOM, 'p1', 'declare', 'low_h', undefined, { '3_h': 'p3' });
    const deadline = _turnTimers.get(ROOM).expiresAt;
    expect(deadline).toBe(Date.now() + 120_000);

    await jest.advanceTimersByTimeAsync(20_000);
    handlePartialSelection(ROOM, 'p1', 'declare', 'low_h', undefined, { '3_h': 'p3', '4_h': 'p3' });

    expect(_turnTimers.get(ROOM).expiresAt).toBe(deadline);
    expect(_frames(ws, 'declaration_timer')).toHaveLength(1);
  });

  it('a new turn gets a fresh grant', async () => {
    handleDeclareSelecting(ROOM, 'p1', 'low_h');
    startPostDeclarationTimer(ROOM, 'p1', ['p1', 'p3', 'p5']);
    await handleChooseNextTurn(ROOM, 'p1', 'p3', null);
    expect(gs.currentTurnPlayerId).toBe('p3');
    expect(_turnTimers.get(ROOM)).toMatchObject({ playerId: 'p3' });

    await jest.advanceTimersByTimeAsync(10_000);
    handleDeclareSelecting(ROOM, 'p3', 'low_h');

    expect(_turnTimers.get(ROOM)).toEqual({ playerId: 'p3', expiresAt: Date.now() + 120_000, isDeclarationPhase: true });
    expect(_frames(ws, 'declaration_timer').map(frame => frame.playerId)).toEqual(['p1', 'p3']);
  });
});

describe('selection draft across a reconnect', () => {
  let server;
  let port;
  let token;
  let playerId;
  let gs;
  const sockets = [];

  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.terminate();
  });

  beforeAll((done) => {
    const session = guestSessionStore.createGuestSession('Alice');
    token = session.token;
    playerId = session.session.sessionId;
    server = http.createServer();
    attachGameSocketServer(server);
    server.listen(0, () => {
      port = server.address().port;
      done();
    });
  });

  afterAll((done) => {
    clearGames();
    guestSessionStore._clearStore();
    server.close(done);
  });

  beforeEach(() => {
    const seats = [playerId, 'b1', 'b2', 'b3', 'b4', 'b5'].map((id, seatIndex) => ({
      seatIndex, playerId: id, displayName: id, avatarId: null,
      teamId: seatIndex % 2 === 0 ? 1 : 2, isBot: id !== playerId, isGuest: id === playerId,
    }));
    gs = createGame({ roomCode: ROOM, roomId: 'room-draft', variant: 'remove_7s', playerCount: 6, seats });
    gs.hands.set(playerId, new Set(['1_h', '2_h', '9_s']));
    gs.hands.set('b1', new Set(['3_h', '8_s']));
    gs.hands.set('b2', new Set(['4_h', '5_h']));
    gs.hands.set('b3', new Set(['6_h', '10_s']));
    gs.hands.set('b4', new Set(['11_s']));
    gs.hands.set('b5', new Set(['12_s', '13_s']));
    gs.status = 'active';
    gs.currentTurnPlayerId = playerId;
  });

  function _connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${port}/ws/game/${ROOM}?token=${token}`);
      sockets.push(ws);
      ws.on('message', (raw) => {
        if (JSON.parse(raw.toString()).type === 'game_init') resolve(ws);
      });
      ws.on('error', reject);
    });
  }

  function _close(ws) {
    return new Promise(resolve => {
      ws.once('close', resolve);
      ws.close();
    });
  }

  async function _settle() {
    for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));
  }

  it('a reconnected page that shows no selection leaves no draft', async () => {
    const first = await _connect();
    first.send(JSON.stringify({ type: 'partial_selection', flow: 'ask', halfSuitId: 'high_s', cardId: '8_s' }));
    await _settle();
    expect(getPartialSelection(ROOM, playerId)).not.toBeNull();
    await _close(first);

    const second = await _connect();
    await _settle();
    expect(getPartialSelection(ROOM, playerId)).toBeNull();
    await _close(second);
  });

  it('a reconnect resends the granted declaration deadline and never grants another', async () => {
    const first = await _connect();
    first.send(JSON.stringify({ type: 'declare_selecting', halfSuitId: 'low_h', moveCount: 0 }));
    await _settle();
    const granted = _turnTimers.get(ROOM);
    expect(granted).toMatchObject({ playerId, isDeclarationPhase: true });
    first.send(JSON.stringify({ type: 'declare_selecting', halfSuitId: null, moveCount: 0 }));
    first.send(JSON.stringify({ type: 'declare_selecting', halfSuitId: 'low_h', moveCount: 0 }));
    await _settle();
    await _close(first);

    const second = new WebSocket(`ws://localhost:${port}/ws/game/${ROOM}?token=${token}`);
    sockets.push(second);
    const frames = [];
    second.on('message', raw => frames.push(JSON.parse(raw.toString())));
    await new Promise(resolve => second.once('open', resolve));
    await _settle();
    second.send(JSON.stringify({ type: 'declare_selecting', halfSuitId: 'low_h', moveCount: 0 }));
    await _settle();

    const timers = frames.filter(frame => frame.type === 'turn_timer' || frame.type === 'declaration_timer');
    expect(timers).toEqual([
      { type: 'declaration_timer', playerId, durationMs: 120_000, expiresAt: granted.expiresAt },
    ]);
    expect(_turnTimers.get(ROOM).expiresAt).toBe(granted.expiresAt);
    await _close(second);
  });

  it('only the selection made after the reconnect runs at timeout', async () => {
    const first = await _connect();
    first.send(JSON.stringify({ type: 'partial_selection', flow: 'ask', halfSuitId: 'high_s', cardId: '8_s' }));
    await _settle();
    await _close(first);

    const second = await _connect();
    second.send(JSON.stringify({ type: 'declare_selecting', halfSuitId: 'low_h', moveCount: 0 }));
    await _settle();
    cancelTurnTimer(ROOM);
    await executeTimedOutTurn(ROOM, playerId);

    expect(_askedCards(gs)).not.toContain('8_s');
    expect(gs.moveHistory.at(-1)).toMatchObject({ type: 'declaration', declarerId: playerId, halfSuitId: 'low_h' });
    await _close(second);
  });
});
