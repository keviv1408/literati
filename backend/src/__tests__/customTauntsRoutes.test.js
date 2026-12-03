'use strict';

const express = require('express');
const request = require('supertest');

const USER = '11111111-1111-4111-8111-111111111111';
let app;
let db;
let guestToken;

beforeEach(() => {
  jest.resetModules();
  const query = { eq: jest.fn().mockReturnThis(), then: (resolve) => Promise.resolve({ data: [], error: null }).then(resolve) };
  db = {
    auth: { getUser: jest.fn(async (token) => token.startsWith('registered') ? { data: { user: { id: token === 'registered-other' ? '22222222-2222-4222-8222-222222222222' : USER, user_metadata: {} } }, error: null } : { data: {}, error: new Error('invalid') }) },
    from: jest.fn(() => ({ select: jest.fn(() => query) })),
    rpc: jest.fn().mockResolvedValue({ data: { status: 'cleared' }, error: null }),
    storage: { from: jest.fn(() => ({ list: jest.fn().mockResolvedValue({ data: [], error: null }) })) },
  };
  require('../db/supabase')._setSupabaseClient(db);
  const store = require('../sessions/guestSessionStore');
  store._clearStore();
  guestToken = store.createGuestSession('Guest').token;
  app = express();
  app.use(express.json());
  app.use('/api/taunts', require('../routes/taunts'));
});

afterEach(() => {
  require('../sessions/guestSessionStore').stopCleanupTimer();
  jest.restoreAllMocks();
});

it.each(['get', 'put'])('requires registered auth for %s', async (method) => {
  const path = method === 'get' ? '/api/taunts/me' : '/api/taunts/me/given/0';
  expect((await request(app)[method](path)).status).toBe(401);
  expect((await request(app)[method](path).set('Authorization', `Bearer ${guestToken}`)).status).toBe(403);
  expect(db.rpc).not.toHaveBeenCalled();
  expect(db.from).not.toHaveBeenCalled();
});

it('returns four slots for the verified account', async () => {
  const response = await request(app).get('/api/taunts/me').set('Authorization', 'Bearer registered');
  expect(response.status).toBe(200);
  expect(response.body.slots).toHaveLength(4);
  expect(response.body.slots[0]).toMatchObject({ outcome: 'given', slot: 0, remaining: 4 });
});

it.each([
  ['given/00', { text: '', avatarId: 'avatar-1' }],
  ['given/2', { text: '', avatarId: 'avatar-1' }],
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

it.each([['busy', 409], ['quota', 429]])('maps %s reservation to HTTP %i', async (status, expected) => {
  db.rpc.mockResolvedValue({ data: { status }, error: null });
  const response = await request(app).put('/api/taunts/me/given/0').set('Authorization', 'Bearer registered').send({ text: 'Line', avatarId: 'avatar-1' });
  expect(response.status).toBe(expected);
});

it('limits PUT to 12 attempts per account per hour, leaving reads and other accounts available', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const save = (token) => request(app).put('/api/taunts/me/given/0').set('Authorization', `Bearer ${token}`).send({ text: '', avatarId: 'avatar-1' });
  for (let attempt = 0; attempt < 12; attempt++) expect((await save('registered')).status).toBe(200);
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
