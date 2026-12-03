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
let storage;
let retired;
beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-11-29T12:00:00Z'));
  rows = [row];
  retired = [];
  const query = { abortSignal: jest.fn().mockReturnThis(), lt: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), in: jest.fn().mockReturnThis(), order: jest.fn().mockReturnThis(), then: (resolve) => Promise.resolve({ data: rows, error: null }).then(resolve) };
  storage = { getPublicUrl: jest.fn((path) => ({ data: { publicUrl: `https://storage/${path}` } })), upload: jest.fn().mockResolvedValue({ error: null }), remove: jest.fn().mockResolvedValue({ error: null }), list: jest.fn().mockResolvedValue({ data: [], error: null }) };
  const retiredQuery = { ...query, then: (resolve) => Promise.resolve({ data: retired, error: null }).then(resolve) };
  db = { from: jest.fn((table) => ({ select: jest.fn(() => table === 'retired_taunt_audio' ? retiredQuery : query), delete: jest.fn(() => retiredQuery) })), storage: { from: jest.fn(() => storage) }, rpc: jest.fn(async (name) => ({ data: name === 'begin_taunt_save' ? { status: 'reserved', budget_reserved: true, previous_path: row.audio_path } : name === 'complete_taunt_save' ? { status: 'saved' } : true, error: null })) };
  generateTaunt.mockReset().mockResolvedValue(Buffer.from('wav'));
});
afterEach(() => jest.useRealTimers());
const input = { userId: USER, outcome: 'given', slot: 0, text: ' New line ', avatarId: 'avatar-2' };
it('returns four fixed slots with UTC calendar allowance', async () => {
  const slots = await getTauntSlots(USER, db);
  expect(slots).toHaveLength(4);
  expect(slots[0]).toEqual({ outcome: 'given', slot: 0, text: 'Old line', avatarId: 'avatar-1', audioUrl: `https://storage/${USER}/old.wav`, remaining: 2, resetAt: '2026-12-01T00:00:00.000Z' });
  expect(slots[3]).toMatchObject({ outcome: 'denied', slot: 1, text: '', remaining: 4, avatarId: null, audioUrl: null });
  rows = [{ ...row, generation_month: '2026-10-01', generation_count: 4 }];
  expect((await getTauntSlots(USER, db))[0].remaining).toBe(4);
});
it('reserves, generates, uploads a versioned WAV, and finalizes', async () => {
  const saved = await saveTaunt(input, db);
  expect(generateTaunt).toHaveBeenCalledWith('New line', 'avatar-2', expect.any(Function));
  const begin = db.rpc.mock.calls.find(([name]) => name === 'begin_taunt_save')[1];
  const complete = db.rpc.mock.calls.find(([name]) => name === 'complete_taunt_save')[1];
  expect(begin).toMatchObject({ p_user_id: USER, p_outcome: 'given', p_slot: 0, p_text: 'New line', p_avatar_id: 'avatar-2' });
  expect(complete.p_token).toBe(begin.p_token);
  expect(complete.p_audio_path).toBe(`${USER}/${begin.p_token}.wav`);
  expect(storage.upload).toHaveBeenCalledWith(complete.p_audio_path, Buffer.from('wav'), { contentType: 'audio/wav', upsert: false });
  expect(saved).toMatchObject({ text: 'New line', avatarId: 'avatar-2', remaining: 1 });
  expect(storage.remove).not.toHaveBeenCalledWith([row.audio_path]);
});
it.each(['unchanged', 'cleared'])('does not generate for %s', async (status) => {
  db.rpc.mockResolvedValue({ data: { status }, error: null });
  await saveTaunt({ ...input, text: status === 'cleared' ? '' : 'Old line' }, db);
  expect(generateTaunt).not.toHaveBeenCalled();
  expect(storage.upload).not.toHaveBeenCalled();
  expect(storage.remove).not.toHaveBeenCalledWith([row.audio_path]);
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
it('cleans only expired retired paths, excluding every current slot defensively', async () => {
  retired = [{ audio_path: row.audio_path }, { audio_path: `${USER}/expired.wav` }];
  await saveTaunt(input, db);
  expect(storage.remove).toHaveBeenCalledWith([`${USER}/expired.wav`]);
  expect(db.from).toHaveBeenCalledWith('retired_taunt_audio');
});
it('does not delete old recordings until their retirement is at least seven days old', async () => {
  storage.list.mockResolvedValue({ data: [{ name: 'old.wav', created_at: '2026-01-01T00:00:00Z' }], error: null });
  await saveTaunt(input, db);
  expect(storage.remove).not.toHaveBeenCalled();
  expect(storage.list).not.toHaveBeenCalled();
});
it('loads one snapshot for registered UUID seats only without mutating inputs', async () => {
  const seats = [{ playerId: USER, isGuest: false }, { playerId: OTHER, isBot: true }, { playerId: OTHER, isGuest: true }, { playerId: 'bot_1' }];
  const result = await loadGameTaunts(seats, db);
  expect(result[0].customTaunts).toEqual({ given: [{ text: row.text, avatarId: row.avatar_id, audioUrl: `https://storage/${row.audio_path}` }], denied: [] });
  expect(result.slice(1).every((seat) => !seat.customTaunts)).toBe(true);
  expect(db.from).toHaveBeenCalledTimes(1);
  expect(seats[0].customTaunts).toBeUndefined();
});
it('fails soft and never queries for only guests or bots', async () => {
  const seats = [{ playerId: USER, isGuest: true }, { playerId: OTHER, isBot: true }];
  expect(await loadGameTaunts(seats, db)).toEqual(seats);
  expect(db.from).not.toHaveBeenCalled();
  db.from.mockImplementation(() => { throw new Error('unavailable'); });
  const humans = [{ playerId: USER }];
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
  retired = [{ audio_path: `${USER}/expired.wav` }];
  await expect(saveTaunt(input, db)).resolves.toMatchObject({ text: 'New line', remaining: 1 });
  expect(db.rpc.mock.calls.filter(([name]) => name === 'complete_taunt_save')).toHaveLength(1);
});

it('releases the lease if loading the reserved quota fails before generation', async () => {
  db.from.mockImplementation(() => { throw new Error('read unavailable'); });
  await expect(saveTaunt(input, db)).rejects.toHaveProperty('statusCode');
  expect(generateTaunt).not.toHaveBeenCalled();
  expect(db.rpc).toHaveBeenCalledWith('settle_taunt_credits', expect.objectContaining({ p_credits: 0 }));
  expect(db.rpc).toHaveBeenCalledWith('cancel_taunt_save', expect.objectContaining({ p_user_id: USER }));
});

it('shows the new UTC month allowance when generation crosses the month boundary', async () => {
  jest.setSystemTime(new Date('2026-11-30T23:59:59Z'));
  generateTaunt.mockImplementation(async () => {
    jest.setSystemTime(new Date('2026-12-01T00:00:01Z'));
    return Buffer.from('wav');
  });
  await expect(saveTaunt(input, db)).resolves.toMatchObject({ remaining: 3, resetAt: '2027-01-01T00:00:00.000Z' });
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
  const seats = [{ playerId: USER, isGuest: false }];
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
