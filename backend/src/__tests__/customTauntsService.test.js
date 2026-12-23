'use strict';
jest.mock('../lib/tauntVoice', () => ({ generateTaunt: jest.fn() }));
const { generateTaunt } = require('../lib/tauntVoice');
const { createClient } = require('@supabase/supabase-js');
const { getTauntSlots, saveTaunt, loadGameTaunts } = require('../services/customTaunts');
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const row = { user_id: USER, outcome: 'given', slot: 0, text: 'Old line', avatar_id: 'avatar-1', audio_path: `${USER}/old.wav`, generation_month: '2026-11-01', generation_count: 2 };
let db;
let rows;
let recordings;
let storage;
let retired;
beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-11-29T12:00:00Z'));
  rows = [row];
  recordings = [row];
  retired = [];
  storage = { getPublicUrl: jest.fn((path) => ({ data: { publicUrl: `https://storage/${path}` } })), upload: jest.fn().mockResolvedValue({ error: null }), remove: jest.fn().mockResolvedValue({ error: null }), list: jest.fn().mockResolvedValue({ data: [], error: null }) };
  db = {
    from: jest.fn(table => {
      const tables = { user_taunt_monthly_usage: rows, user_avatar_taunts: recordings, retired_taunt_audio: retired, removed_lines: [] };
      let data = tables[table];
      let count;
      const sortKeys = [];
      if (!data) throw new Error(`Unexpected table ${table}`);
      return {
        select() { return this; },
        update() { return this; },
        delete() { return this; },
        eq(key, value) { data = data.filter(item => item[key] === value); return this; },
        in(key, values) { data = data.filter(item => values.includes(item[key])); return this; },
        lt(key, value) { data = data.filter(item => item[key] < value); return this; },
        or() { return this; },
        order(key) { sortKeys.push(key); return this; },
        range(start, end) {
          count = data.length;
          data = [...data].sort((a, b) => {
            for (const key of sortKeys) {
              if (a[key] < b[key]) return -1;
              if (a[key] > b[key]) return 1;
            }
            return 0;
          }).slice(start, end + 1);
          return this;
        },
        limit(size) { data = data.slice(0, size); return this; },
        maybeSingle() { return Promise.resolve({ data: data[0] ?? null, error: null }); },
        abortSignal() { return this; },
        then(resolve) { return Promise.resolve({ data: data.slice(0, 1000), count, error: null }).then(resolve); },
      };
    }),
    storage: { from: jest.fn(() => storage) },
    rpc: jest.fn(async (name) => ({ data: name === 'begin_taunt_save' ? { status: 'reserved', budget_reserved: true, slot: 17, previous_path: row.audio_path } : name === 'complete_taunt_save' ? { status: 'saved', remaining: 7 } : true, error: null })),
  };
  generateTaunt.mockReset().mockResolvedValue(Buffer.from('wav'));
});
afterEach(() => jest.useRealTimers());
const input = { userId: USER, outcome: 'given', slot: 0, text: ' New line ', avatarId: 'avatar-2' };
it('returns only saved lines with pooled UTC calendar allowance and a zero floor for migrated accounts', async () => {
  const { slots, remaining } = await getTauntSlots(USER, db, 'avatar-1');
  expect(remaining).toBe(8);
  expect(slots).toEqual([{ outcome: 'given', slot: 0, text: 'Old line', avatarId: 'avatar-1', audioUrl: `https://storage/${USER}/old.wav`, remaining: 8, resetAt: '2026-12-01T00:00:00.000Z' }]);
  rows = [{ ...row, generation_count: 13 }];
  expect((await getTauntSlots(USER, db, 'avatar-1')).remaining).toBe(0);
  rows = [{ ...row, generation_month: '2026-10-01', generation_count: 13 }];
  expect((await getTauntSlots(USER, db, 'avatar-1')).remaining).toBe(10);
});
it('reads saved slots independently for each avatar with the same account allowance', async () => {
  recordings.push(
    { ...row, avatar_id: 'avatar-3', text: 'Third avatar', audio_path: `${USER}/third.wav` },
    { ...row, user_id: OTHER, avatar_id: 'avatar-3', slot: 1, text: 'Other account' },
  );
  const third = await getTauntSlots(USER, db, 'avatar-3');
  expect(third.slots).toHaveLength(1);
  expect(third.slots[0]).toMatchObject({ text: 'Third avatar', avatarId: 'avatar-3', audioUrl: `https://storage/${USER}/third.wav`, remaining: 8 });
  const unsaved = await getTauntSlots(USER, db, 'avatar-2');
  expect(unsaved).toMatchObject({ slots: [], remaining: 8 });
});
it('reserves, generates, uploads a versioned WAV, and finalizes', async () => {
  const saved = await saveTaunt(input, db);
  expect(generateTaunt).toHaveBeenCalledWith('New line', 'avatar-2', expect.any(Function));
  const begin = db.rpc.mock.calls.find(([name]) => name === 'begin_taunt_save')[1];
  const complete = db.rpc.mock.calls.find(([name]) => name === 'complete_taunt_save')[1];
  expect(begin).toMatchObject({ p_user_id: USER, p_outcome: 'given', p_slot: 0, p_text: 'New line', p_avatar_id: 'avatar-2' });
  expect(complete.p_token).toBe(begin.p_token);
  expect(complete.p_audio_path).toBe(`${USER}/${begin.p_token}.wav`);
  expect(storage.upload).toHaveBeenCalledWith(complete.p_audio_path, Buffer.from('wav'), { contentType: 'audio/wav', cacheControl: '300', upsert: false });
  expect(saved).toMatchObject({ text: 'New line', avatarId: 'avatar-2', remaining: 7 });
  expect(storage.remove).not.toHaveBeenCalledWith([row.audio_path]);
});
it.each(['unchanged', 'cleared'])('does not generate for %s', async (status) => {
  db.rpc.mockResolvedValue({ data: { status, slot: 0, remaining: 8, previous_path: `${USER}/two.wav` }, error: null });
  const text = status === 'cleared' ? '' : 'Second voice';
  const saved = await saveTaunt({ ...input, text }, db);
  expect(saved).toMatchObject({ text, avatarId: status === 'cleared' ? null : 'avatar-2', remaining: 8, audioUrl: status === 'cleared' ? null : `https://storage/${USER}/two.wav` });
  expect(generateTaunt).not.toHaveBeenCalled();
  expect(storage.upload).not.toHaveBeenCalled();
  expect(storage.remove).not.toHaveBeenCalledWith([row.audio_path]);
});
it('completes or cancels an append using the allocated slot', async () => {
  const append = { ...input, slot: -1 };
  const saved = await saveTaunt(append, db);
  expect(saved).toMatchObject({ slot: 17, remaining: 7 });
  expect(db.rpc).toHaveBeenCalledWith('begin_taunt_save', expect.objectContaining({ p_slot: -1 }));
  expect(db.rpc).toHaveBeenCalledWith('complete_taunt_save', expect.objectContaining({ p_slot: 17 }));
  generateTaunt.mockRejectedValueOnce(new Error('provider timeout'));
  await expect(saveTaunt(append, db)).rejects.toHaveProperty('statusCode');
  expect(db.rpc).toHaveBeenCalledWith('cancel_taunt_save', expect.objectContaining({ p_slot: 17 }));
});
it.each([['busy', 409], ['quota', 429]])('maps %s without spending credits', async (status, statusCode) => {
  db.rpc.mockResolvedValue({ data: { status }, error: null });
  await expect(saveTaunt(input, db)).rejects.toMatchObject({ statusCode });
  expect(generateTaunt).not.toHaveBeenCalled();
});
it.each(['provider', 'upload', 'finalize'])('cancels %s failure and preserves the old recording', async (failure) => {
  if (failure === 'provider') generateTaunt.mockRejectedValue(Object.assign(new Error('Failed'), { statusCode: 502 }));
  if (failure === 'upload') storage.upload.mockResolvedValue({ error: new Error('upload failed') });
  if (failure === 'finalize') db.rpc.mockImplementation(async (name) => ({ data: name === 'begin_taunt_save' ? { status: 'reserved', budget_reserved: true } : name === 'cancel_taunt_save' ? true : { status: 'stale' }, error: null }));
  await expect(saveTaunt(input, db)).rejects.toHaveProperty('statusCode');
  expect(db.rpc).toHaveBeenCalledWith('cancel_taunt_save', expect.objectContaining({ p_user_id: USER }));
  expect(storage.remove).not.toHaveBeenCalledWith([row.audio_path]);
  if (failure === 'finalize') expect(storage.remove).toHaveBeenCalledWith([expect.stringMatching(new RegExp(`^${USER}/.+\\.wav$`))]);
});
it('cleans only expired paths and protects recordings still saved on other avatars', async () => {
  const another = { ...row, avatar_id: 'avatar-4', audio_path: `${USER}/four.wav` };
  for (let i = 1; i <= 1050; i++) recordings.push({ ...row, slot: i, audio_path: `${USER}/line-${i}.wav` });
  recordings.push(another);
  retired = [row.audio_path, another.audio_path, `${USER}/expired.wav`].map(audio_path => ({
    user_id: USER, audio_path, retired_at: '2026-11-01T00:00:00.000Z',
  }));
  await saveTaunt(input, db);
  expect(storage.remove).toHaveBeenCalledWith([`${USER}/expired.wav`]);
  expect(db.from).toHaveBeenCalledWith('retired_taunt_audio');
});
it('does not delete old recordings until their retirement is at least seven days old', async () => {
  retired = [{ user_id: USER, audio_path: `${USER}/recent.wav`, retired_at: '2026-11-23T00:00:00.000Z' }];
  storage.list.mockResolvedValue({ data: [{ name: 'old.wav', created_at: '2026-01-01T00:00:00Z' }], error: null });
  await saveTaunt(input, db);
  expect(storage.remove).not.toHaveBeenCalled();
  expect(storage.list).not.toHaveBeenCalled();
});
it('loads one snapshot keyed by both account and seat avatar, in slot order', async () => {
  recordings.unshift(
    { ...row, slot: 1, text: 'Second', audio_path: `${USER}/second.wav` },
    { ...row, avatar_id: 'avatar-2', text: 'Wrong avatar' },
    { ...row, user_id: OTHER, text: 'Wrong owner' },
  );
  const seats = [
    { playerId: USER, avatarId: 'avatar-1' }, { playerId: OTHER, avatarId: 'avatar-2' },
    { playerId: USER, avatarId: 'avatar-1', isBot: true }, { playerId: USER, avatarId: 'avatar-1', isGuest: true },
    { playerId: 'bot_1', avatarId: 'avatar-1' }, { playerId: USER, avatarId: null },
  ];
  const result = await loadGameTaunts(seats, db);
  expect(result[0].customTaunts).toEqual({ given: [
    { text: row.text, avatarId: row.avatar_id, audioUrl: `https://storage/${row.audio_path}` },
    { text: 'Second', avatarId: 'avatar-1', audioUrl: `https://storage/${USER}/second.wav` },
  ], denied: [] });
  expect(result.slice(1).every((seat) => !seat.customTaunts)).toBe(true);
  expect(db.from).toHaveBeenCalledTimes(1);
  expect(seats[0].customTaunts).toBeUndefined();
});
it('loads an avatar’s full library past the PostgREST page limit for settings and games', async () => {
  recordings = Array.from({ length: 1051 }, (_, slot) => ({ ...row, slot, text: `Line ${slot}` })).reverse();
  const collection = await getTauntSlots(USER, db, 'avatar-1');
  expect(collection.slots).toHaveLength(1051);
  expect(collection.slots[0].slot).toBe(0);
  expect(collection.slots.at(-1).slot).toBe(1050);
  const [player] = await loadGameTaunts([{ playerId: USER, avatarId: 'avatar-1' }], db);
  expect(player.customTaunts.given.map(line => line.text)).toEqual(collection.slots.map(line => line.text));
  expect(player.customTaunts.denied).toEqual([]);
});
it('fails soft and never queries for only guests or bots', async () => {
  const seats = [{ playerId: USER, isGuest: true }, { playerId: OTHER, isBot: true }];
  expect(await loadGameTaunts(seats, db)).toEqual(seats);
  expect(db.from).not.toHaveBeenCalled();
  db.from.mockImplementation(() => { throw new Error('unavailable'); });
  const humans = [{ playerId: USER, avatarId: 'avatar-1' }];
  expect(await loadGameTaunts(humans, db)).toEqual(humans);
});

it('never deletes audio published by a completion whose response was lost', async () => {
  db.rpc.mockImplementation(async (name, params) => {
    if (name === 'begin_taunt_save') return { data: { status: 'reserved', budget_reserved: true }, error: null };
    if (name === 'complete_taunt_save') {
      rows = [{ ...row, text: params.p_text, audio_path: params.p_audio_path }];
      return { data: null, error: new Error('lost response') };
    }
    return { data: false, error: null };
  });
  await expect(saveTaunt(input, db)).rejects.toMatchObject({ statusCode: 503 });
  expect(storage.remove).not.toHaveBeenCalled();
});

it('does not lose a successful save if best-effort old-audio cleanup fails', async () => {
  storage.remove.mockRejectedValue(new Error('cleanup unavailable'));
  retired = [{ user_id: USER, audio_path: `${USER}/expired.wav`, retired_at: '2026-11-01T00:00:00.000Z' }];
  await expect(saveTaunt(input, db)).resolves.toMatchObject({ text: 'New line', remaining: 7 });
  expect(db.rpc.mock.calls.filter(([name]) => name === 'complete_taunt_save')).toHaveLength(1);
});

it('shows the new UTC month allowance when generation crosses the month boundary', async () => {
  jest.setSystemTime(new Date('2026-11-30T23:59:59Z'));
  db.rpc.mockResolvedValueOnce({ data: { status: 'reserved', budget_reserved: true } })
    .mockResolvedValueOnce({ data: { status: 'saved', remaining: 9, generation_month: '2026-12-01' } });
  generateTaunt.mockImplementation(async () => {
    jest.setSystemTime(new Date('2026-12-01T00:00:01Z'));
    return Buffer.from('wav');
  });
  await expect(saveTaunt(input, db)).resolves.toMatchObject({ remaining: 9, resetAt: '2027-01-01T00:00:00.000Z' });
});

it.each(['cleared', 'unchanged'])('reports the fresh allowance when a %s reply arrives after UTC month rollover', async (status) => {
  jest.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  db.rpc.mockResolvedValueOnce({ data: { status, slot: 0, remaining: 0, generation_month: '2026-11-01', previous_path: row.audio_path } });
  await expect(saveTaunt({ ...input, text: status === 'cleared' ? '' : 'Same' }, db)).resolves.toMatchObject({
    remaining: 10, resetAt: '2027-01-01T00:00:00.000Z',
  });
});

it('preserves a published clip retired by another save before a lost completion response is handled', async () => {
  db.rpc.mockImplementation(async (name, params) => {
    if (name === 'begin_taunt_save') return { data: { status: 'reserved', budget_reserved: true }, error: null };
    if (name === 'complete_taunt_save') {
      retired = [{ audio_path: params.p_audio_path }];
      rows = [];
      return { data: null, error: new Error('completed, then cleared, but response was lost') };
    }
    return { data: false, error: null };
  });
  await expect(saveTaunt(input, db)).rejects.toMatchObject({ statusCode: 503 });
  expect(storage.remove).not.toHaveBeenCalled();
});

it.each(['false', 'error', 'throw', 'unknown'])('preserves uploaded audio when lease cancellation is %s', async (failure) => {
  db.rpc.mockImplementation(async (name) => {
    if (name === 'begin_taunt_save') return { data: { status: 'reserved', budget_reserved: true }, error: null };
    if (name === 'complete_taunt_save') return { data: null, error: new Error('uncertain completion') };
    if (failure === 'throw') throw new Error('cancel transport failed');
    return { data: failure === 'false' ? false : null, error: failure === 'error' ? new Error('cancel failed') : null };
  });
  await expect(saveTaunt(input, db)).rejects.toMatchObject({ statusCode: 503 });
  expect(storage.remove).not.toHaveBeenCalled();
});


it('aborts an unavailable snapshot read after three seconds and starts with stock taunts', async () => {
  jest.useRealTimers();
  let signal;
  const fetch = jest.fn((_url, options) => {
    signal = options.signal;
    if (!signal) return Promise.reject(new Error('No timeout signal supplied'));
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const client = createClient('https://taunts-test.invalid', 'test-service-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch },
  });
  const timeout = jest.spyOn(AbortSignal, 'timeout');
  const seats = [{ playerId: USER, isGuest: false, avatarId: 'avatar-1' }];
  try {
    await expect(loadGameTaunts(seats, client)).resolves.toBe(seats);
    expect(timeout).toHaveBeenCalledWith(3000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(true);
    expect(signal.reason.name).toBe('TimeoutError');
  } finally {
    timeout.mockRestore();
  }
});

it.each(['avatar-13', 'avatar-14', 'avatar-15', 'avatar-16'])('checks %s ownership before reserving and generating', async avatarId => {
  db.rpc.mockResolvedValueOnce({data:{owned:[]}});
  await expect(saveTaunt({ ...input, avatarId }, db)).rejects.toMatchObject({statusCode:403});
  expect(generateTaunt).not.toHaveBeenCalled();
  db.rpc.mockResolvedValueOnce({ data: { owned: [avatarId] } });
  await saveTaunt({ ...input, avatarId }, db);
  expect(generateTaunt).toHaveBeenCalledWith('New line', avatarId, expect.any(Function));
});

it('fails closed before synthesis when the database has not reserved the site budget', async () => {
  db.rpc.mockResolvedValueOnce({ data: { status: 'reserved' }, error: null });
  await expect(saveTaunt(input, db)).rejects.toMatchObject({ statusCode: 503 });
  expect(generateTaunt).not.toHaveBeenCalled();
  expect(db.rpc.mock.calls.map(([name]) => name)).toEqual(['begin_taunt_save', 'cancel_taunt_save']);
});

it('settles the provider cost even if storage rejects the generated audio', async () => {
  generateTaunt.mockImplementationOnce(async (text, avatarId, recordCost) => {
    await recordCost(7);
    return Buffer.from('recorded');
  });
  storage.upload.mockResolvedValueOnce({ error: new Error('storage unavailable') });
  await expect(saveTaunt(input, db)).rejects.toMatchObject({ statusCode: 502 });
  const reservation = db.rpc.mock.calls[0][1];
  expect(db.rpc).toHaveBeenCalledWith('settle_taunt_credits', { p_token: reservation.p_token, p_credits: 7 });
  expect(db.rpc.mock.calls.map(([name]) => name)).toEqual(['begin_taunt_save', 'settle_taunt_credits', 'cancel_taunt_save']);
});
