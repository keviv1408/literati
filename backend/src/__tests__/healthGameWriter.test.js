'use strict';

const { EventEmitter } = require('node:events');
const request = require('supertest');
const { Pool } = require('pg');
const { _setSupabaseClient } = require('../db/supabase');
const app = require('../index');

jest.mock('pg', () => ({ Pool: jest.fn() }));

const originalUrl = process.env.GAME_SAVE_DATABASE_URL;
const db = { rpc: jest.fn() };
const missing = Object.assign(new Error('query returned no rows'), { code: 'P0002' });
const client = Object.assign(new EventEmitter(), { query: jest.fn(), release: jest.fn() });
const pool = Object.assign(new EventEmitter(), { connect: jest.fn() });
let now = Date.now();

beforeAll(() => {
  Pool.mockImplementation(() => pool);
  _setSupabaseClient(db);
});

beforeEach(() => {
  process.env.GAME_SAVE_DATABASE_URL = 'postgres://literati_game_writer:test@localhost/test';
  now += 60_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  pool.connect.mockResolvedValue(client);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

afterAll(() => {
  _setSupabaseClient(null);
  if (originalUrl === undefined) delete process.env.GAME_SAVE_DATABASE_URL;
  else process.env.GAME_SAVE_DATABASE_URL = originalUrl;
});

test('shares the real pool and accepts only its expected missing-room response', async () => {
  client.query.mockRejectedValueOnce(missing);
  const responses = await Promise.all(Array.from({ length: 8 }, () =>
    request(app).get('/health/game-writer/pool')));
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok', transport: 'pool' });
    expect(response.headers['cache-control']).toBe('no-store');
  }
  expect(pool.connect).toHaveBeenCalledTimes(1);
  expect(client.query).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining('select public.save_game_update('),
    values: [null, expect.any(String), 1, expect.any(String), {}, null, 'in_progress'],
  }));
  expect(client.release).toHaveBeenCalledWith(false);
  expect(db.rpc).not.toHaveBeenCalled();
  await request(app).get('/health/game-writer/https').expect(503, { status: 'error' });
  await request(app).get('/health/game-writer/pool').expect(200);
});

test('a denied save fails the check even when REST is available', async () => {
  client.query.mockRejectedValueOnce(Object.assign(new Error('private'), { code: '42501' }));
  await request(app).get('/health/game-writer/pool').expect(503, { status: 'error' });
  expect(console.warn).toHaveBeenCalledWith('[game-save] writer health check failed', { transport: 'pool', phase: 'query' });
  expect(client.release).toHaveBeenCalledWith(true);
  expect(db.rpc).not.toHaveBeenCalled();
});

test('an unavailable pool recovers on the next sample', async () => {
  pool.connect.mockRejectedValueOnce(new Error('private'));
  await request(app).get('/health/game-writer/pool').expect(503, { status: 'error' });
  expect(console.warn).toHaveBeenCalledWith('[game-save] writer health check failed', { transport: 'pool', phase: 'pool-acquire' });
  now += 5001;
  client.query.mockRejectedValueOnce(missing);
  await request(app).get('/health/game-writer/pool').expect(200);
});

test('the HTTPS path calls the save RPC and detects a missing pool configuration', async () => {
  delete process.env.GAME_SAVE_DATABASE_URL;
  db.rpc.mockResolvedValueOnce({ error: missing });
  await request(app).get('/health/game-writer/pool').expect(503, { status: 'error' });
  await request(app).get('/health/game-writer/https').expect(200, { status: 'ok', transport: 'https' });
  expect(db.rpc).toHaveBeenCalledWith('save_game_update', expect.objectContaining({ p_room_id: null }));
  expect(pool.connect).not.toHaveBeenCalled();
});

test.each([{ error: { code: '42501' } }, { error: null }])('rejects unexpected RPC responses', async result => {
  delete process.env.GAME_SAVE_DATABASE_URL;
  db.rpc.mockResolvedValueOnce(result);
  await request(app).get('/health/game-writer/https').expect(503, { status: 'error' });
});
