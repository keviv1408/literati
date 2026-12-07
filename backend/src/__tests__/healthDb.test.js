'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { createClient } = require('@supabase/supabase-js');
const request = require('supertest');

const { _setSupabaseClient } = require('../db/supabase');
const app = require('../index');

function _buildSupabaseMock() {
  const chain = {};
  chain.select = jest.fn().mockReturnValue(chain);
  chain.limit = jest.fn().mockReturnValue(chain);
  chain.abortSignal = jest.fn();
  return { client: { from: jest.fn().mockReturnValue(chain) }, chain };
}

describe('GET /health/db', () => {
  let mock;
  let consoleErrorSpy;

  let now = Date.now();
  beforeEach(() => {
    now += 60_000;
    jest.useFakeTimers({ now, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    mock = _buildSupabaseMock();
    _setSupabaseClient(mock.client);
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    consoleErrorSpy.mockRestore();
    _setSupabaseClient(null);
  });

  it('returns 200 ok when the query succeeds', async () => {
    mock.chain.abortSignal.mockResolvedValue({ data: [], error: null });

    const res = await request(app).get('/health/db');

    expect(res.status).toBe(200);
    expect(res.headers['ratelimit-policy']).toBe('12;w=60');
    expect(res.body.status).toBe('ok');
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
    expect(mock.client.from).toHaveBeenCalledWith('rooms');
    expect(mock.chain.select).toHaveBeenCalledWith('id');
    expect(mock.chain.limit).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('returns 503 without error text when the query returns an error', async () => {
    mock.chain.abortSignal.mockResolvedValue({ data: null, error: { message: 'boom' } });

    const res = await request(app).get('/health/db');

    expect(res.status).toBe(503);
    expect(res.headers['ratelimit-policy']).toBe('12;w=60');
    expect(res.body.status).toBe('error');
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('boom');
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it('returns 503 when the query throws', async () => {
    mock.chain.abortSignal.mockRejectedValue(new Error('fetch failed'));

    const res = await request(app).get('/health/db');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('error');
    expect(JSON.stringify(res.body)).not.toContain('fetch failed');
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it('shares a delayed read, aborts the Supabase fetch at its deadline and samples recovery', async () => {
    let started;
    const fetching = new Promise(resolve => { started = resolve; });
    const fetch = jest.fn((_url, { signal }) => {
      started(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    _setSupabaseClient(createClient('https://example.test', 'test-key', { global: { fetch } }));
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const client = request(server);
      const first = client.get('/health/db').then(res => res);
      const signal = await fetching;
      const secondRequest = once(server, 'request');
      const second = client.get('/health/db').then(res => res);
      await secondRequest;
      await jest.advanceTimersByTimeAsync(4_999);
      expect(signal.aborted).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      const responses = await Promise.all([first, second]);
      for (const res of responses) {
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ status: 'error', timestamp: new Date().toISOString() });
      }
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(4_999);
      await client.get('/health/db').expect(503, responses[0].body);
      expect(fetch).toHaveBeenCalledTimes(1);
      fetch.mockResolvedValueOnce(new Response('[]'));
      await jest.advanceTimersByTimeAsync(1);
      const recovered = await client.get('/health/db').expect('Cache-Control', 'no-store').expect(200);
      expect(recovered.body.status).toBe('ok');
      expect(recovered.body.timestamp).not.toBe(responses[0].body.timestamp);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('clears the timeout once the query settles', async () => {
    mock.chain.abortSignal.mockResolvedValue({ data: [], error: null });

    const res = await request(app).get('/health/db');

    expect(res.status).toBe(200);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('GET /health', () => {
  afterEach(() => {
    _setSupabaseClient(null);
  });

  it('returns 200 without touching Supabase', async () => {
    const mock = _buildSupabaseMock();
    _setSupabaseClient(mock.client);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(Object.keys(res.headers).filter((name) => /^(x-)?ratelimit/.test(name))).toEqual([]);
    expect(res.body.status).toBe('ok');
    expect(mock.client.from).not.toHaveBeenCalled();
  });
});
