'use strict';

const http = require('node:http');
const express = require('express');
const request = require('supertest');

const USER = '11111111-1111-4111-8111-111111111111';
let db;
let guestToken;
let handler;
let profile;
let query;

// One port for the whole file. With a new port for each request, some requests reach the server of another suite.
const app = http.createServer((req, res) => handler(req, res));
beforeAll((done) => { app.listen(0, '127.0.0.1', done); });
afterAll((done) => { app.close(done); });

beforeEach(() => {
  jest.resetModules();
  profile = { data: { avatar_id: 'avatar-3' }, error: null };
  query = { eq: jest.fn().mockReturnThis(), in: jest.fn().mockReturnThis(), order: jest.fn().mockReturnThis(),
    range: jest.fn().mockReturnThis(), maybeSingle: () => Promise.resolve({ data: null }),
    then: (resolve) => Promise.resolve({ data: [], error: null }).then(resolve) };
  db = {
    auth: { getUser: jest.fn(async (token) => token.startsWith('registered') ? { data: { user: { id: token === 'registered-other' ? '22222222-2222-4222-8222-222222222222' : USER, user_metadata: {} } }, error: null } : { data: {}, error: new Error('invalid') }) },
    from: jest.fn(table => ({ select: jest.fn(() => table === 'user_profiles' ? { eq: (...args) => {
      query.eq(...args);
      return { maybeSingle: async () => profile };
    } } : query), update: () => query })),
    rpc: jest.fn().mockResolvedValue({ data: { status: 'cleared', remaining: 10 }, error: null }),
    storage: { from: jest.fn(() => ({ getPublicUrl: path => ({ data: { publicUrl: `https://storage/${path}` } }) })) },
  };
  require('../db/supabase')._setSupabaseClient(db);
  const store = require('../sessions/guestSessionStore');
  store._clearStore();
  guestToken = store.createGuestSession('Guest').token;
  handler = express();
  handler.use(express.json());
  handler.use('/api/taunts', require('../routes/taunts'));
});

afterEach(() => {
  require('../sessions/guestSessionStore').stopCleanupTimer();
  jest.restoreAllMocks();
});

it.each([['get', '/api/taunts/me'], ['post', '/api/taunts/me/given'], ['put', '/api/taunts/me/given/0']])('requires registered auth for %s', async (method, path) => {
  expect((await request(app)[method](path)).status).toBe(401);
  expect((await request(app)[method](path).set('Authorization', `Bearer ${guestToken}`)).status).toBe(403);
  expect(db.rpc).not.toHaveBeenCalled();
  expect(db.from).not.toHaveBeenCalled();
});

it('returns four slots for the verified account’s equipped profile avatar when omitted', async () => {
  const response = await request(app).get('/api/taunts/me').set('Authorization', 'Bearer registered');
  expect(response.status).toBe(200);
  expect(response.body.slots).toHaveLength(4);
  expect(response.body.slots[0]).toMatchObject({ outcome: 'given', slot: 0, remaining: 10 });
  expect(db.from).toHaveBeenCalledWith('user_profiles');
  expect(query.eq).toHaveBeenCalledWith('id', USER);
  expect(query.eq).toHaveBeenCalledWith('avatar_id', 'avatar-3');
});

it('uses the default avatar when no profile avatar has been set', async () => {
  profile.data = { avatar_id: null };
  const response = await request(app).get('/api/taunts/me').set('Authorization', 'Bearer registered');
  expect(response.status).toBe(200);
  expect(query.eq).toHaveBeenCalledWith('avatar_id', 'avatar-1');
});

it('reads the requested avatar under the verified account without a profile lookup', async () => {
  const response = await request(app).get('/api/taunts/me?avatarId=avatar-4&userId=another-user').set('Authorization', 'Bearer registered');
  expect(response.status).toBe(200);
  expect(db.from).not.toHaveBeenCalledWith('user_profiles');
  expect(response.body).toMatchObject({ slots: [], remaining: 10, resetAt: expect.any(String) });
  expect(query.eq).toHaveBeenCalledWith('user_id', USER);
  expect(query.eq).toHaveBeenCalledWith('avatar_id', 'avatar-4');
});

it.each(['avatarId=', 'avatarId=invalid', 'avatarId=avatar-1&avatarId=avatar-2'])('rejects an invalid avatar filter %s', async (filter) => {
  const response = await request(app).get(`/api/taunts/me?${filter}`).set('Authorization', 'Bearer registered');
  expect(response.status).toBe(400);
  expect(db.from).not.toHaveBeenCalled();
});

it('returns an error when the equipped avatar cannot be read', async () => {
  profile = { error: new Error('unavailable') };
  const response = await request(app).get('/api/taunts/me').set('Authorization', 'Bearer registered');
  expect(response.status).toBe(503);
  expect(db.from).not.toHaveBeenCalledWith('user_avatar_taunts');
});

it.each([
  ['given/00', { text: '', avatarId: 'avatar-1' }],
  ['given/-1', { text: '', avatarId: 'avatar-1' }],
  ['given/2147483648', { text: '', avatarId: 'avatar-1' }],
  ['won/0', { text: '', avatarId: 'avatar-1' }],
  ['given/0', { text: 12, avatarId: 'avatar-1' }],
  ['given/0', { text: 'x', avatarId: 'avatar-17' }],
  ['given/0', { text: 'x', avatarId: ['avatar-1'] }],
  ['given/0', { text: 'x'.repeat(31), avatarId: 'avatar-1' }],
  ['given/0', { text: 'bad\nline', avatarId: 'avatar-1' }],
])('rejects invalid input at %s without reserving quota', async (path, body) => {
  const response = await request(app).put(`/api/taunts/me/${path}`).set('Authorization', 'Bearer registered').send(body);
  expect(response.status).toBe(400);
  expect(db.rpc).not.toHaveBeenCalled();
});

it('counts Unicode code points, trims text, and never trusts body user ID', async () => {
  db.rpc.mockResolvedValue({ data: { status: 'unchanged' }, error: null });
  const text = '😀'.repeat(30);
  const response = await request(app).put('/api/taunts/me/given/1').set('Authorization', 'Bearer registered').send({ userId: 'someone-else', text: `  ${text}  `, avatarId: 'avatar-1' });
  expect(response.status).toBe(200);
  expect(db.rpc).toHaveBeenCalledWith('begin_taunt_save', expect.objectContaining({ p_user_id: USER, p_text: text, p_slot: 1 }));
});

it.each([['busy', 409], ['quota', 429], ['missing', 404]])('maps %s reservation to HTTP %i', async (status, expected) => {
  db.rpc.mockResolvedValue({ data: { status }, error: null });
  const response = await request(app).put('/api/taunts/me/given/0').set('Authorization', 'Bearer registered').send({ text: 'Line', avatarId: 'avatar-1' });
  expect(response.status).toBe(expected);
});

it('returns the existing stable slot when a duplicate is appended at quota', async () => {
  db.rpc.mockResolvedValue({ data: { status: 'unchanged', slot: 21, previous_path: `${USER}/line.wav`, remaining: 0 } });
  const response = await request(app).post('/api/taunts/me/denied').set('Authorization', 'Bearer registered').send({ text: 'Line', avatarId: 'avatar-1' });
  expect(response.status).toBe(200);
  expect(response.body.slot).toMatchObject({ outcome: 'denied', slot: 21, text: 'Line', avatarId: 'avatar-1', remaining: 0, audioUrl: `https://storage/${USER}/line.wav` });
  expect(db.rpc).toHaveBeenCalledWith('begin_taunt_save', expect.objectContaining({ p_slot: -1 }));
});

it('rejects an empty append and clears by stable ID', async () => {
  const auth = ['Authorization', 'Bearer registered'];
  const body = { text: '  ', avatarId: 'avatar-1' };
  expect((await request(app).post('/api/taunts/me/given').set(...auth).send(body)).status).toBe(400);
  expect(db.rpc).not.toHaveBeenCalled();
  const cleared = await request(app).put('/api/taunts/me/given/46').set(...auth).send(body);
  expect(cleared.status).toBe(200);
  expect(cleared.body.slot).toMatchObject({ slot: 46, text: '', audioUrl: null, avatarId: null, remaining: 10 });
});

it('shares the 12-attempt hourly limit across POST and PUT, leaving reads and other accounts available', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const save = (token) => request(app).put('/api/taunts/me/given/0').set('Authorization', `Bearer ${token}`).send({ text: 'A line', avatarId: 'avatar-1' });
  db.rpc.mockResolvedValue({ data: { status: 'unchanged', remaining: 10, slot: 3, previous_path: `${USER}/sample.wav` } });
  const append = await request(app).post('/api/taunts/me/given').set('Authorization', 'Bearer registered').send({ text: 'A line', avatarId: 'avatar-1' });
  expect(append.status).toBe(200);
  for (let attempt = 1; attempt < 12; attempt++) expect((await save('registered')).status).toBe(200);
  const limited = await save('registered');
  expect(limited.status).toBe(429);
  expect(limited.headers['ratelimit-policy']).toBe('12;w=3600');
  expect(limited.body).toEqual({ error: 'Too many save attempts. Please try again in an hour.', code: 'save_rate_limited' });
  expect(warn.mock.calls).toEqual([['[rate-limit] taunt-save PUT /api/taunts/me/:outcome/:slot']]);
  expect((await request(app).get('/api/taunts/me').set('Authorization', 'Bearer registered')).status).toBe(200);
  expect((await save('registered-other')).status).toBe(200);
});

it('returns configuration failure and releases the reservation without revealing secrets', async () => {
  const key = process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  db.rpc.mockImplementation(async (name) => ({ data: name === 'begin_taunt_save' ? { status: 'reserved', budget_reserved: true } : true, error: null }));
  try {
    const response = await request(app).put('/api/taunts/me/given/0').set('Authorization', 'Bearer registered').send({ text: 'Hello', avatarId: 'avatar-1' });
    expect(response.status).toBe(503);
    expect(db.rpc).toHaveBeenCalledWith('settle_taunt_credits', expect.objectContaining({ p_credits: 0 }));
    expect(db.rpc).toHaveBeenCalledWith('cancel_taunt_save', expect.objectContaining({ p_user_id: USER }));
  } finally {
    if (key !== undefined) process.env.ELEVENLABS_API_KEY = key;
  }
});

it.each([
  [402, { code: 'insufficient_credits' }],
  [401, { status: 'quota_exceeded' }],
])('releases the slot and reports exhausted provider credits for HTTP %i', async (status, detail) => {
  const key = process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY = 'test-key';
  jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ detail: { ...detail, message: 'private provider details' } }, { status }));
  db.rpc.mockImplementation(async (name) => ({ data: name === 'begin_taunt_save' ? { status: 'reserved', budget_reserved: true } : true, error: null }));
  try {
    const response = await request(app).put('/api/taunts/me/given/0').set('Authorization', 'Bearer registered').send({ text: 'Hello', avatarId: 'avatar-1' });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'recording_credits_unavailable', error: 'Literati is out of recording credits. Try again later.' });
    expect(db.rpc.mock.calls.map(([name]) => name)).toEqual(['begin_taunt_save', 'cancel_taunt_save']);
  } finally {
    if (key === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = key;
  }
});

it('returns a distinct site-wide limit before sending anything to the provider', async () => {
  db.rpc.mockResolvedValueOnce({ data: { status: 'site_quota' }, error: null });
  const provider = jest.spyOn(global, 'fetch');
  const response = await request(app).put('/api/taunts/me/given/0').set('Authorization', 'Bearer registered').send({ text: 'Hello', avatarId: 'avatar-1' });
  expect(response.status).toBe(429);
  expect(response.body.code).toBe('site_recording_limit');
  expect(provider).not.toHaveBeenCalled();
  expect(db.rpc).toHaveBeenCalledTimes(1);
});
