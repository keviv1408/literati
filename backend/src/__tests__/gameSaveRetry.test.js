'use strict';

const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

// The real pool picks the connection for each try. Only the network behind it is fake.
const mockNetwork = { connections: [], reachable: true, answer: null };

class MockConnection extends EventEmitter {
  constructor() {
    super();
    Object.assign(this, { _queryable: true, silent: false, open: true, queries: [], ref() {}, unref() {} });
    this.connection = { stream: { destroy: () => this.connected(new Error('Connection terminated unexpectedly')) } };
    mockNetwork.connections.push(this);
  }

  connect(connected) {
    this.connected = connected;
    if (mockNetwork.reachable) setTimeout(connected, 50);
  }

  async query(query) {
    this.queries.push(query);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Query read timeout')), query.query_timeout);
    });
    const answer = this.silent ? new Promise(() => {}) : mockNetwork.answer(this, query);
    try {
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  end(closed) {
    this.open = false;
    // pg cuts the socket under an open query, but says goodbye to an idle one, which a dead socket never confirms.
    if (!this.silent || this.queries.length) closed();
  }
}

jest.mock('pg', () => {
  const pg = jest.requireActual('pg');
  return { ...pg, Pool: jest.fn(options => new pg.Pool({ ...options, Client: MockConnection })) };
});

const previousUrl = process.env.GAME_SAVE_DATABASE_URL;
let transport;
let DatabaseError;

beforeEach(() => {
  // The pool hands out idle connections on the next tick.
  jest.useFakeTimers({ doNotFake: ['nextTick'] });
  jest.spyOn(performance, 'now').mockImplementation(() => Date.now());
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  process.env.GAME_SAVE_DATABASE_URL = 'postgresql://literati_game_writer:test@localhost/postgres';
  Object.assign(mockNetwork, { connections: [], reachable: true, answer: async () => ({}) });
  // Every test needs its own pool, and the transport keeps one per module.
  jest.resetModules();
  transport = require('../game/gameSaveTransport');
  ({ DatabaseError } = require('pg'));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

afterAll(() => {
  if (previousUrl === undefined) delete process.env.GAME_SAVE_DATABASE_URL;
  else process.env.GAME_SAVE_DATABASE_URL = previousUrl;
});

function _update() {
  return {
    p_room_id: randomUUID(), p_generation: randomUUID(), p_sequence: 7, p_write_id: randomUUID(),
    p_event: { changes: [] }, p_checkpoint: null, p_status: 'in_progress',
  };
}

function _save(update = _update()) {
  const started = Date.now();
  const save = { update, settled: false };
  save.done = transport.saveGameUpdate(null, update).then(() => {}, error => { save.error = error; }).then(() => {
    save.settled = true;
    save.ms = Date.now() - started;
  });
  return save;
}

async function _finish(saves) {
  await jest.advanceTimersByTimeAsync(15_000);
  await Promise.all(saves.map(save => save.done));
}

async function _openIdleConnections(count) {
  await _finish(Array.from({ length: count }, () => _save()));
  expect(mockNetwork.connections).toHaveLength(count);
  await jest.advanceTimersByTimeAsync(11_000);
  for (const connection of mockNetwork.connections) connection.queries.length = 0;
  console.warn.mockClear();
}

function _silence() {
  for (const connection of mockNetwork.connections) connection.silent = true;
}

async function _mostOpenConnections() {
  let most = 0;
  for (let i = 0; i < 200; i += 1) {
    await jest.advanceTimersByTimeAsync(50);
    most = Math.max(most, mockNetwork.connections.filter(({ open }) => open).length);
  }
  return most;
}

function _queries() {
  return mockNetwork.connections.flatMap(connection => connection.queries);
}

test('a save on a dead idle connection succeeds on a new one, and each dead one costs one slow save', async () => {
  await _openIdleConnections(2);
  _silence();
  const save = _save();
  await jest.advanceTimersByTimeAsync(4_000);
  expect(save.error).toBeUndefined();
  expect(save.ms).toBeLessThan(4_000);
  const [first, second] = _queries();
  expect(second.text).toBe(first.text);
  expect(second.values).toEqual(first.values);
  expect(second.values[3]).toBe(save.update.p_write_id);

  const next = _save();
  await jest.advanceTimersByTimeAsync(4_000);
  expect(next.error).toBeUndefined();
  expect(next.ms).toBeLessThan(4_000);
  const later = _save();
  await _finish([later]);
  expect(later.ms).toBeLessThan(100);
});

test('the extra connection is new for every retry and closes after it', async () => {
  for (let i = 0; i < 2; i += 1) {
    await _openIdleConnections(1);
    _silence();
    const save = _save();
    await jest.advanceTimersByTimeAsync(4_000);
    expect(save.error).toBeUndefined();
    expect(mockNetwork.connections.map(({ open, queries }) => [open, queries.length])).toEqual([[true, 1], [false, 1]]);
    await _finish([save]);
    mockNetwork.connections = [];
  }
});

test('a slow save leaves healthy idle connections alone', async () => {
  await _openIdleConnections(3);
  const [, , slow] = mockNetwork.connections;
  mockNetwork.answer = connection => new Promise(resolve => { setTimeout(resolve, connection === slow ? 5_000 : 5, {}); });
  mockNetwork.reachable = false;
  const stuck = _save();
  await jest.advanceTimersByTimeAsync(4_000);
  const others = [_save(), _save()];
  await _finish([stuck, ...others]);
  expect([stuck, ...others].map(({ error, ms }) => [error, ms])).toEqual([[undefined, 5_000], [undefined, 5], [undefined, 5]]);
});

test('saves stuck on every pooled connection all recover through one extra connection', async () => {
  await _openIdleConnections(4);
  _silence();
  const saves = Array.from({ length: 4 }, () => _save());
  const mostOpen = await _mostOpenConnections();
  await _finish(saves);
  expect(saves.map(({ error }) => error)).toEqual(Array(4).fill(undefined));
  expect(Math.max(...saves.map(({ ms }) => ms))).toBeLessThan(4_000);
  expect(mostOpen).toBe(5);
});

test('a slow database is not asked again for saves it already answered', async () => {
  await _openIdleConnections(4);
  const recovered = Date.now() + 5_000;
  mockNetwork.answer = () => new Promise(resolve => { setTimeout(resolve, recovered - Date.now(), {}); });
  const saves = Array.from({ length: 4 }, () => _save());
  const mostOpen = await _mostOpenConnections();
  await _finish(saves);
  expect(saves.map(({ error, ms }) => [error, ms])).toEqual(Array(4).fill([undefined, 5_000]));
  expect(mostOpen).toBe(5);
  expect(_queries()).toHaveLength(5);
});

test('a retry whose turn comes too late is not sent', async () => {
  await _openIdleConnections(4);
  mockNetwork.answer = () => new Promise(() => {});
  const saves = [];
  for (let i = 0; i < 4; i += 1) {
    saves.push(_save());
    await jest.advanceTimersByTimeAsync(500);
  }
  await _finish(saves);
  expect(saves.every(({ error, ms }) => error && ms <= 10_000)).toBe(true);
  expect(_queries()).toHaveLength(5);
});

test('a slow first try still counts when the retry is refused', async () => {
  await _openIdleConnections(1);
  mockNetwork.answer = () => new Promise(resolve => { setTimeout(resolve, 5_000, {}); });
  mockNetwork.reachable = false;
  const save = _save();
  await jest.advanceTimersByTimeAsync(3_500);
  mockNetwork.connections[1].connected(new DatabaseError('too many connections', 0, 'error'));
  await _finish([save]);
  expect(save.error).toBeUndefined();
  expect(save.ms).toBe(5_000);
});

test('a retry does not trust a connection that answered before the silence', async () => {
  await _openIdleConnections(2);
  mockNetwork.connections[1].silent = true;
  const stuck = _save();
  await jest.advanceTimersByTimeAsync(1_000);
  const other = _save();
  await jest.advanceTimersByTimeAsync(100);
  _silence();
  await _finish([stuck, other]);
  expect([stuck.error, other.error]).toEqual([undefined, undefined]);
  expect(stuck.ms).toBeLessThan(4_000);
});

test('a connection lost during the save is replaced at once', async () => {
  await _openIdleConnections(1);
  mockNetwork.answer = async connection => {
    if (connection === mockNetwork.connections[0]) throw new Error('Connection terminated unexpectedly');
  };
  const save = _save();
  await _finish([save]);
  expect(save.error).toBeUndefined();
  expect(save.ms).toBeLessThan(200);
  expect(_queries()).toHaveLength(2);
});

test('an error from the database is final', async () => {
  const refused = Object.assign(new DatabaseError('Game update is out of order or the room is closed', 0, 'error'), { code: 'P0001' });
  mockNetwork.answer = async () => { throw refused; };
  const save = _save();
  await _finish([save]);
  expect(save.error).toBe(refused);
  expect(_queries()).toHaveLength(1);
  expect(console.warn).not.toHaveBeenCalled();
});

test('an error from the database stays final after a retry has started', async () => {
  await _openIdleConnections(2);
  const refused = new DatabaseError('Game update is out of order or the room is closed', 0, 'error');
  mockNetwork.answer = connection => new Promise((resolve, reject) => {
    if (mockNetwork.connections.indexOf(connection) < 2) setTimeout(reject, 4_000, refused);
    else setTimeout(resolve, 2_000, {});
  });
  const saves = [_save(), _save()];
  await _finish(saves);
  expect(saves.map(({ error, ms }) => [error, ms])).toEqual(Array(2).fill([refused, 4_000]));
  expect(_queries()).toHaveLength(3);
});

test('a failed login is not retried', async () => {
  mockNetwork.reachable = false;
  const save = _save();
  mockNetwork.connections[0].connected(new Error('Connection terminated unexpectedly'));
  await _finish([save]);
  expect(save.error.message).toBe('Connection terminated unexpectedly');
  expect(mockNetwork.connections).toHaveLength(1);
});

test('two tries without an answer fail within ten seconds', async () => {
  mockNetwork.answer = () => new Promise(() => {});
  const save = _save();
  await _finish([save]);
  expect(save.error).toBeDefined();
  expect(save.ms).toBeGreaterThan(9_000);
  expect(save.ms).toBeLessThanOrEqual(10_000);
  expect(_queries()).toHaveLength(2);
});

test('a retry that cannot connect fails within ten seconds and gives its connection back', async () => {
  await _openIdleConnections(1);
  _silence();
  mockNetwork.reachable = false;
  const save = _save();
  await jest.advanceTimersByTimeAsync(10_000);
  expect(save.settled).toBe(true);
  expect(save.error).toBeDefined();

  mockNetwork.connections[1].connected();
  await jest.advanceTimersByTimeAsync(0);
  expect(mockNetwork.connections[1].queries).toHaveLength(0);
  const closing = transport.closeGameSavePool();
  await jest.advanceTimersByTimeAsync(0);
  await closing;
});

test('shutdown waits for a save that is being retried', async () => {
  await _openIdleConnections(2);
  _silence();
  const save = _save();
  await jest.advanceTimersByTimeAsync(1_000);
  const closed = transport.closeGameSavePool().then(() => save.settled);
  await _finish([save]);
  expect(save.error).toBeUndefined();
  expect(await closed).toBe(true);
  expect(mockNetwork.connections.map(({ open }) => open)).toEqual([false, false, false]);
});

test('the writer health check still makes one ten-second try', async () => {
  await _openIdleConnections(1);
  _silence();
  const check = transport.probeGameWriter(null).catch(error => error);
  await jest.advanceTimersByTimeAsync(15_000);
  expect((await check).message).toBe('Query read timeout');
  expect(_queries().map(query => query.query_timeout)).toEqual([10_000]);
  expect(console.warn).toHaveBeenCalledTimes(1);
  expect(console.warn).toHaveBeenCalledWith('[game-save] writer health check failed', { transport: 'pool', phase: 'query' });
});

test('one log line reports a retry without saying which game it was', async () => {
  await _openIdleConnections(1);
  // The health check's refusal is an answer too.
  mockNetwork.answer = async () => { throw Object.assign(new DatabaseError('no rows', 0, 'error'), { code: 'P0002' }); };
  await transport.probeGameWriter(null);
  await jest.advanceTimersByTimeAsync(20_000);
  mockNetwork.answer = async () => ({});
  _silence();
  const save = _save();
  await _finish([save]);
  expect(console.warn.mock.calls).toEqual([
    ['[game-save] no answer from Postgres, trying once more', { waitedMs: 3_000, idleMs: 20_000 }],
  ]);
});

test('a game whose save gets no answer twice sends its players to reconnect', async () => {
  const { createGameState } = require('../game/gameState');
  const { getGame, registerConnection, setGame } = require('../game/gameStore');
  const { handleAskCard } = require('../game/gameSocketServer');
  require('../db/supabase')._setSupabaseClient({});
  const roomCode = 'NOSAVE';
  const seats = Array.from({ length: 6 }, (_, i) => ({
    seatIndex: i, teamId: i % 2 + 1, playerId: `seat${i}`, displayName: `Seat ${i}`, isBot: false,
  }));
  const game = createGameState({ roomCode, roomId: randomUUID(), variant: 'remove_7s', playerCount: 6, seats });
  seats.forEach(({ playerId }, i) => game.hands.set(playerId, new Set([`${8 + i}_d`])));
  game.currentTurnPlayerId = 'seat0';
  setGame(roomCode, game);
  const frames = [];
  registerConnection(roomCode, 'seat2', { readyState: 1, send: raw => frames.push(JSON.parse(raw)), close: jest.fn() });
  mockNetwork.answer = () => new Promise(() => {});

  void handleAskCard(roomCode, 'seat0', 'seat1', '9_d', null);
  await jest.advanceTimersByTimeAsync(9_000);
  expect(_queries()).toHaveLength(2);
  expect(getGame(roomCode)).toBe(game);
  await jest.advanceTimersByTimeAsync(1_000);
  expect(frames).toContainEqual(expect.objectContaining({ type: 'error', code: 'SAVE_FAILED' }));
  expect(getGame(roomCode)).toBeUndefined();
});
