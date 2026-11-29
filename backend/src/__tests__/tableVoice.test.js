'use strict';

const { queueTableVoice, readTableVoice } = require('../lib/tableVoice');
const liveGamesStore = require('../liveGames/liveGamesStore');
const { getGame, deleteGame } = require('../game/gameStore');
const { handleAutoStartMatchmaking, _setSupabaseClientFactory } = require('../ws/roomSocketServer');

const mockFiles = new Map();
jest.mock('node:fs/promises', () => ({
  mkdir: jest.fn(),
  readFile: async file => {
    if (!mockFiles.has(file)) throw Object.assign(new Error(), { code: 'ENOENT' });
    return mockFiles.get(file);
  },
  writeFile: async (file, bytes) => mockFiles.set(file, bytes),
  rename: async (src, dest) => { mockFiles.set(dest, mockFiles.get(src)); mockFiles.delete(src); },
}));

const seats = ['Maya', 'Ana', 'Lin', 'Raj', 'Omar', 'Jo', 'Bo', 'Kai'].map((displayName, i) =>
  ({ displayName, teamId: i % 2 + 1 }));
const oldKey = process.env.ELEVENLABS_API_KEY;

beforeEach(() => {
  mockFiles.clear();
  process.env.ELEVENLABS_API_KEY = 'test-only';
  jest.spyOn(global, 'fetch').mockImplementation(async (_, init) => {
    const { text } = JSON.parse(init.body);
    return new Response(Buffer.from(text));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  if (oldKey === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = oldKey;
});

it.each([[6, 18], [8, 32]])('prepares a %i-player lobby with %i isolated introductions', async (count, pairs) => {
  const players = seats.slice(0, count);
  queueTableVoice(players);
  queueTableVoice(players);
  const pack = await readTableVoice(players);
  expect(Object.keys(pack)).toHaveLength(pairs);
  expect(pack['Maya asks Ana']).toBeTruthy();
  expect(pack['Ana asks Maya']).toBeTruthy();
  expect(pack['Maya asks Lin']).toBeUndefined();
  expect(pack.Maya).toBeUndefined();
  for (const [intro, audio] of Object.entries(pack)) {
    expect(Buffer.from(audio, 'base64').toString()).toBe(intro + '.');
  }
  for (const [url] of global.fetch.mock.calls) expect(url).toContain('output_format=mp3_44100_128');
  queueTableVoice(players);
  await readTableVoice(players);
  expect(global.fetch).toHaveBeenCalledTimes(pairs);
});

it('only buys newly missing clips after a team change and leaves gameplay read-only', async () => {
  queueTableVoice(seats);
  await readTableVoice(seats);
  const changed = seats.map((s, i) => i < 2 ? { ...s, teamId: 3 - s.teamId } : s);
  global.fetch.mockClear();
  expect((await readTableVoice(changed))['Maya asks Lin']).toBeUndefined();
  expect(global.fetch).not.toHaveBeenCalled();
  queueTableVoice(changed);
  const pack = await readTableVoice(changed);
  const scripts = global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body).text);
  expect(scripts).toContain('Maya asks Lin.');
  expect(scripts).not.toContain('Maya asks Ana.');
  expect(pack['Maya asks Lin']).toBeTruthy();
  expect(scripts).toHaveLength(12);
});

it('starts with the available clips on failure and retries the missing pair at the next lobby', async () => {
  global.fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
  queueTableVoice(seats);
  expect(Object.keys(await readTableVoice(seats))).toHaveLength(31);
  global.fetch.mockClear();
  queueTableVoice(seats);
  expect(Object.keys(await readTableVoice(seats))).toHaveLength(32);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

it('deals the cards while two recordings are in flight and delivers the completed lobby pack', async () => {
  const room = 'VOICE1';
  const players = seats.slice(0, 6);
  const clients = new Map(players.map(player => [player.displayName, { ...player, userId: player.displayName }]));
  const db = {
    from: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(),
    update: jest.fn().mockReturnThis(), maybeSingle: jest.fn().mockResolvedValue({ data: { id: room, status: 'waiting' } }),
  };
  _setSupabaseClientFactory(() => db);
  let finishRecording;
  const paused = new Promise(resolve => { finishRecording = resolve; });
  global.fetch.mockImplementation(async (_, init) => {
    await paused;
    return new Response(JSON.parse(init.body).text);
  });
  try {
    const start = handleAutoStartMatchmaking(room, clients, 6);
    await new Promise(resolve => setImmediate(resolve));
    expect(getGame(room).hands.get('Maya').size).toBe(8);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const pack = readTableVoice(players);
    finishRecording();
    await start;
    expect(Object.keys(await pack)).toHaveLength(18);
    expect(global.fetch).toHaveBeenCalledTimes(18);
  } finally {
    finishRecording();
    await readTableVoice(players);
    deleteGame(room);
    liveGamesStore.removeGame(room);
    _setSupabaseClientFactory(null);
  }
});

it('returns the cached pairs when the lobby deadline expires and skips queued requests', async () => {
  const players = seats.slice(0, 4);
  queueTableVoice(players.slice(0, 2));
  const cached = await readTableVoice(players);
  global.fetch.mockClear().mockImplementation((_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  jest.useFakeTimers();
  try {
    queueTableVoice(players);
    const pack = readTableVoice(players);
    await jest.advanceTimersByTimeAsync(30000);
    expect(await pack).toEqual(cached);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});
