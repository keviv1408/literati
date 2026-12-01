'use strict';

const { EventEmitter } = require('node:events');
const { randomUUID, X509Certificate } = require('node:crypto');
const { Pool } = require('pg');
const { saveGameSnapshot, startGameJournal, resumeGameJournal } = require('../game/gameJournal');
const { closeGameSavePool, probeGameSavePool, saveGameUpdate } = require('../game/gameSaveTransport');

jest.mock('pg', () => ({ Pool: jest.fn() }));

const previousUrl = process.env.GAME_SAVE_DATABASE_URL;
const connection = Object.assign(new EventEmitter(), { query: jest.fn(), release: jest.fn() });
const pool = Object.assign(new EventEmitter(), { connect: jest.fn(), end: jest.fn(), query: jest.fn() });
const db = { rpc: jest.fn() };

beforeAll(() => {
  Pool.mockImplementation(() => pool);
  pool.connect.mockResolvedValue(connection);
  connection.query.mockResolvedValue({});
  process.env.GAME_SAVE_DATABASE_URL = 'postgresql://literati_game_writer.test:test@aws-1-ap-northeast-2.pooler.supabase.com/postgres';
});

afterAll(async () => {
  await closeGameSavePool();
  if (previousUrl === undefined) delete process.env.GAME_SAVE_DATABASE_URL;
  else process.env.GAME_SAVE_DATABASE_URL = previousUrl;
});

test.each([
  'postgresql://postgres:test@localhost/postgres',
  'postgresql://literati_game_writer.test:test@localhost/postgres?sslmode=disable',
])('rejects an unsafe connection URL before opening a socket', async url => {
  const safeUrl = process.env.GAME_SAVE_DATABASE_URL;
  try {
    process.env.GAME_SAVE_DATABASE_URL = url;
    await expect(saveGameUpdate(db, {})).rejects.toThrow('Expected a game writer');
    expect(Pool).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  } finally {
    process.env.GAME_SAVE_DATABASE_URL = safeUrl;
  }
});

test('a retry uses the original write ID before the next move and terminal checkpoint', async () => {
  const game = { roomId: randomUUID() };
  startGameJournal(game, randomUUID());
  connection.query.mockRejectedValueOnce(new Error('lost acknowledgement')).mockResolvedValue({});
  const active = { status: 'active', moveHistory: [] };
  await expect(saveGameSnapshot(game, db, active)).rejects.toThrow('lost acknowledgement');
  expect(connection.release).toHaveBeenLastCalledWith(true);

  const move = { type: 'ask' };
  await saveGameSnapshot(game, db, { ...active, moveHistory: [move] });
  await saveGameSnapshot(game, db, { status: 'completed', moveHistory: [move] });
  const queries = connection.query.mock.calls.map(([query]) => query);
  expect(queries[0].values).toEqual(queries[1].values);
  expect(queries.map(query => query.values[2])).toEqual([0, 0, 1, 2]);
  expect(queries[2].text).toContain('public.save_game_update(');
  expect(queries[2].values[4].moves).toEqual([move]);
  expect(queries[3].text).toContain('public.complete_game_update(');
  expect(queries[3].values[5].moveHistory).toEqual([move]);
  expect(connection.release).toHaveBeenLastCalledWith(false);
  expect(connection.listenerCount('error')).toBe(0);
  expect(Pool).toHaveBeenCalledTimes(1);
  expect(Pool).toHaveBeenCalledWith(expect.objectContaining({
    keepAlive: true, keepAliveInitialDelayMillis: 30_000,
    min: 1, max: 4, ssl: { rejectUnauthorized: true, ca: expect.any(String) }, connectionTimeoutMillis: 10_000,
  }));
  expect(new X509Certificate(Pool.mock.calls[0][0].ssl.ca).fingerprint256).toBe(
    '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA',
  );
  expect(db.rpc).not.toHaveBeenCalled();
});

test('benchmark timings cover fast saves and errors on both transports', async () => {
  const log = jest.spyOn(console, 'info').mockImplementation(() => {});
  const url = process.env.GAME_SAVE_DATABASE_URL;
  const originalHosts = process.env.GAME_SAVE_BENCHMARK_HOST_IDS;
  process.env.GAME_SAVE_BENCHMARK_HOST_IDS = randomUUID();
  const update = { p_room_id: randomUUID(), p_sequence: 2, p_write_id: randomUUID() };
  try {
    await saveGameUpdate(db, update, 'pool');
    connection.query.mockRejectedValueOnce(new Error('query failed'));
    await expect(saveGameUpdate(db, update, 'pool')).rejects.toThrow('query failed');
    delete process.env.GAME_SAVE_DATABASE_URL;
    db.rpc.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: new Error('HTTP failed') });
    await saveGameUpdate(db, update);
    await expect(saveGameUpdate(db, update)).rejects.toThrow('HTTP failed');
    const events = log.mock.calls.map(([, event]) => JSON.parse(event));
    expect(events.map(e => [e.transport, e.failed])).toEqual([
      ['pool', false], ['pool', true], ['https', false], ['https', true],
    ]);
    for (const event of events) {
      expect(event).toMatchObject({ roomId: update.p_room_id, sequence: 2,
        writeId: update.p_write_id, totalMs: expect.any(Number), at: expect.any(String) });
    }
    expect(events[0].poolWaitMs).toEqual(expect.any(Number));
    expect(events[2].queryAndCommitMs).toBeNull();
  } finally {
    process.env.GAME_SAVE_DATABASE_URL = url;
    if (originalHosts === undefined) delete process.env.GAME_SAVE_BENCHMARK_HOST_IDS;
    else process.env.GAME_SAVE_BENCHMARK_HOST_IDS = originalHosts;
    log.mockRestore();
  }
});

test('ten benchmark rooms alternate and keep their assignment through a restore', async () => {
  const hosts = Array.from({ length: 10 }, () => randomUUID());
  const oldHosts = process.env.GAME_SAVE_BENCHMARK_HOST_IDS;
  process.env.GAME_SAVE_BENCHMARK_HOST_IDS = hosts.join(',');
  const http = { rpc: jest.fn().mockResolvedValue({ error: null }) };
  const log = jest.spyOn(console, 'info').mockImplementation(() => {});
  try {
    for (const [index, host] of [randomUUID(), ...hosts.slice().reverse()].entries()) {
      const game = { roomId: randomUUID(), players: [{ isGuest: true, playerId: host }] };
      const generation = randomUUID();
      const snapshot = { status: 'active', players: game.players, moveHistory: [] };
      startGameJournal(game, generation);
      await saveGameSnapshot(game, http, snapshot);
      const restored = { ...game };
      resumeGameJournal(restored, { generation, sequence: 0 }, snapshot);
      await saveGameSnapshot(restored, http, { ...snapshot, status: 'completed' });
      const events = log.mock.calls.slice(-2).map(([, msg]) => JSON.parse(msg));
      const expected = index > 0 && hosts.indexOf(host) % 2 === 0 ? 'pool' : 'https';
      expect(events.map(event => event.transport)).toEqual([expected, expected]);
    }
    expect(http.rpc).toHaveBeenCalledTimes(12);
  } finally {
    if (oldHosts === undefined) delete process.env.GAME_SAVE_BENCHMARK_HOST_IDS;
    else process.env.GAME_SAVE_BENCHMARK_HOST_IDS = oldHosts;
    log.mockRestore();
  }
});

test('the startup probe reports its result and leaves failed pooled traffic on the pool', async () => {
  const info = jest.spyOn(console, 'info').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const badLogin = Object.assign(new Error('failed login'), { code: '28P01' });
  pool.query.mockResolvedValueOnce({}).mockRejectedValueOnce(badLogin);
  const http = { rpc: jest.fn() };
  try {
    await probeGameSavePool();
    expect(pool.query).toHaveBeenCalledWith({ text: 'select 1', query_timeout: 10_000 });
    expect(info).toHaveBeenCalledWith('[game-save] pool startup probe passed');
    await probeGameSavePool();
    expect(error).toHaveBeenCalledWith('[game-save] pool startup probe failed', { code: '28P01' });
    pool.connect.mockRejectedValueOnce(badLogin);
    await expect(saveGameUpdate(http, {})).rejects.toBe(badLogin);
    expect(http.rpc).not.toHaveBeenCalled();
  } finally {
    info.mockRestore();
    error.mockRestore();
  }
});
