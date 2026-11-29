'use strict';

const { prepareTableVoice, readTableVoice } = require('../lib/tableVoice');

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
    const characters = Array.from(JSON.parse(init.body).text);
    return Response.json({
      audio_base64: Buffer.alloc(characters.length * 480).toString('base64'),
      alignment: { characters, character_start_times_seconds: characters.map((_, i) => i / 100),
        character_end_times_seconds: characters.map((_, i) => (i + 1) / 100) },
    });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  if (oldKey === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = oldKey;
});

it.each([[6, 18], [8, 32]])('prepares a %i-player lobby with %i introductions and one name per seat', async (count, pairs) => {
  const players = seats.slice(0, count);
  await Promise.all([prepareTableVoice(players), prepareTableVoice(players)]);
  const pack = await readTableVoice(players);
  expect(Object.keys(pack)).toHaveLength(count + pairs);
  expect(pack['Maya asks Ana']).toBeTruthy();
  expect(pack['Ana asks Maya']).toBeTruthy();
  expect(pack['Maya asks Lin']).toBeUndefined();
  await prepareTableVoice(players);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

it('only buys newly missing clips after a team change and leaves gameplay read-only', async () => {
  await prepareTableVoice(seats);
  const changed = seats.map((s, i) => i < 2 ? { ...s, teamId: 3 - s.teamId } : s);
  expect((await readTableVoice(changed))['Maya asks Lin']).toBeUndefined();
  await prepareTableVoice(changed);
  const script = JSON.parse(global.fetch.mock.calls[1][1].body).text;
  expect(script).toContain('Maya asks Lin.');
  expect(script).not.toContain('Maya asks Ana.');
  expect(script.slice(0, -1).split('. ')).not.toContain('Ana');
  expect((await readTableVoice(changed))['Maya asks Lin']).toBeTruthy();
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

it('starts without name audio on provider failure and retries at the next lobby', async () => {
  global.fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await prepareTableVoice(seats);
  expect(await readTableVoice(seats)).toEqual({});
  await prepareTableVoice(seats);
  expect(Object.keys(await readTableVoice(seats))).toHaveLength(40);
});
