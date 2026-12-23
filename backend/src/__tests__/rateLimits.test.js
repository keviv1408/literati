'use strict';

const request = require('supertest');
const { _setSupabaseClient } = require('../db/supabase');
const { createGuestSession } = require('../sessions/guestSessionStore');
const app = require('../index');

const originalTrustProxy = app.get('trust proxy');
let nextClient = 1;
let client;
let db;
let warn;
let now = Date.now();

beforeAll(() => app.set('trust proxy', 'loopback'));
afterAll(() => app.set('trust proxy', originalTrustProxy));

beforeEach(() => {
  now += 60_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.replaceProperty(process.env, 'NODE_ENV', 'production');
  client = request.agent(app).set('X-Forwarded-For', `192.0.2.${nextClient++}`);
  db = {
    from: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    abortSignal: jest.fn().mockResolvedValue({ error: null }),
  };
  _setSupabaseClient(db);
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  _setSupabaseClient(null);
  jest.restoreAllMocks();
});

it('keeps health checks available after all 200 player requests are spent', async () => {
  const playerPath = '/api/auth/avatars';
  for (let count = 0; count < 200; count++) {
    await client.get(playerPath).expect(200);
  }
  const limited = await client.get('/private-room-code?token=private').expect(429);
  expect(limited.headers['ratelimit-policy']).toBe('200;w=900');
  expect(limited.body).toEqual({ error: 'Too many requests, please try again later' });
  expect(warn.mock.calls).toEqual([['[rate-limit] general /*']]);

  await client.get('/health').expect(200);
  await client.get('/health/db').expect('RateLimit-Remaining', '11').expect(200);
});

it('rejects the 13th DB check before querying and leaves the player budget available', async () => {
  for (let count = 0; count < 12; count++) {
    await client.get('/health/db').expect(200);
  }
  const limited = await client.get('/health/db?token=private').expect(429);
  expect(limited.headers['ratelimit-policy']).toBe('12;w=60');
  expect(limited.headers['retry-after']).toBeDefined();
  expect(db.from).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls).toEqual([['[rate-limit] health-db GET /health/db']]);

  await client.get('/health').expect(200);
  await client.get('/api/auth/avatars').expect('RateLimit-Remaining', '199').expect(200);
});

it.each([
  {
    path: '/api/auth/guest', limit: 20, seconds: 900, status: 400,
    label: 'guest-create POST /api/auth/guest',
    body: { error: 'Too Many Requests', message: 'Too many guest sessions created from this IP. Please try again later.' },
  },
  {
    path: '/api/rooms', limit: 5, seconds: 60, status: 400, token: createGuestSession('Host').token,
    label: 'room-create POST /api/rooms',
    body: { error: 'Too many room creation attempts, please wait' },
  },
  {
    path: '/api/rooms/ABC123/voice/join', limit: 10, seconds: 60, status: 401,
    label: 'voice-join POST /api/rooms/:roomCode/voice/join',
    body: { error: 'Too many voice join attempts, please wait' },
  },
])('preserves the $limit-request window and rejection for $path', async ({ path, limit, seconds, status, label, body, token }) => {
  if (token) client.set('Authorization', `Bearer ${token}`);
  for (let count = 0; count < limit; count++) {
    await client.post(path).expect(status);
  }
  const limited = await client.post(path)
    .query({ token: 'private' })
    .set('Authorization', `Bearer ${token ?? 'private'}`)
    .expect(429);
  expect(limited.headers['ratelimit-policy']).toBe(`${limit};w=${seconds}`);
  expect(limited.body).toEqual(body);
  expect(warn.mock.calls).toEqual([[`[rate-limit] ${label}`]]);
});
