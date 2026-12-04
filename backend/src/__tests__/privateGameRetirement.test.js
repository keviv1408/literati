'use strict';

const http = require('node:http');
const request = require('supertest');
const WebSocket = require('ws');
const app = require('../index');
const { findReturningSeat } = require('../game/gameState');
const { getGame } = require('../game/gameStore');
const { createGuestSession } = require('../sessions/guestSessionStore');
const { getSupabaseClient } = require('../db/supabase');

jest.mock('../db/supabase', () => ({ getSupabaseClient: jest.fn() }));

test.each([
  ['get', '/api/rooms/active'],
  ['get', '/api/rooms/spectate/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
  ['get', '/api/live-games'],
  ['post', '/api/matchmaking/join'],
])('%s %s is retired', async (method, path) => {
  await request(app)[method](path).expect(404);
  expect(getSupabaseClient).not.toHaveBeenCalled();
});

test('only saved player seats can return using an identity or guest recovery key', () => {
  const seats = [
    { playerId: 'registered' },
    { playerId: 'guest-a', guestRecoveryKey: 'seat-key' },
    { playerId: 'former-viewer', role: 'spectator', guestRecoveryKey: 'viewer-key' },
    { playerId: 'spectator_123' },
    { playerId: 'former-player', guestRecoveryKey: 'former-key', abandoned: true },
  ];
  expect(findReturningSeat(seats, 'registered')).toBe(seats[0]);
  expect(findReturningSeat(seats, 'new-session', 'seat-key')).toBe(seats[1]);
  expect(findReturningSeat(seats, 'former-viewer')).toBeUndefined();
  expect(findReturningSeat(seats, 'new-session', 'viewer-key')).toBeUndefined();
  expect(findReturningSeat(seats, 'spectator_123')).toBeUndefined();
  expect(findReturningSeat(seats, 'former-player')).toBeUndefined();
  expect(findReturningSeat(seats, 'new-session', 'former-key')).toBeUndefined();
});

describe('retired socket access', () => {
  let server;
  let game;
  let lobby;
  let address;

  beforeAll(async () => {
    server = http.createServer();
    ({ game, lobby } = app.attachPlayerSockets(server));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    address = 'ws://127.0.0.1:' + server.address().port;
  });

  afterAll(async () => {
    await Promise.all([game, lobby].map(wss => new Promise(resolve => wss.close(resolve))));
    await new Promise(resolve => server.close(resolve));
  });

  test.each(['/ws', '/ws/live-games', '/ws/live-games?updates=delta-v1', '/ws/room/SHORT'])(
    'refuses the websocket upgrade on %s',
    async path => {
      const socket = new WebSocket(address + path);
      const status = await new Promise((resolve, reject) => {
        socket.once('open', () => { socket.terminate(); reject(new Error('Unexpected upgrade')); });
        socket.once('error', reject);
        socket.once('unexpected-response', (_request, response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
        });
      });
      expect(status).toBe(404);
    },
  );

  async function _framesOnClose(path) {
    const frames = [];
    const socket = new WebSocket(address + path);
    socket.on('message', data => frames.push(JSON.parse(data)));
    await new Promise((resolve, reject) => {
      socket.once('close', resolve);
      socket.once('error', reject);
    });
    return frames.filter(frame => frame.type !== 'heartbeat');
  }

  test.each([
    '/ws/room/ABCDEF?role=spectator',
    '/ws/room/ABCDEF?role=player&role=spectator',
    '/ws/game/ABCDEF?spectatorToken=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    '/ws/game/ABCDEF?spectate=1',
  ])('rejects %s before looking up a room', async path => {
    expect(await _framesOnClose(path)).toEqual([{ type: 'closing', code: 4003, reason: 'Player connections only' }]);
    expect(getSupabaseClient).not.toHaveBeenCalled();
  });

  test('an authenticated player cannot join a historical matchmaking lobby', async () => {
    const guest = createGuestSession('Outside player');
    const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: async () => ({
      data: { id: 'old-room', status: 'waiting', is_matchmaking: true, player_count: 6 },
    }) };
    getSupabaseClient.mockReturnValue({ from: () => query });
    const response = await request(app).post('/api/rooms/ABCDEF/join')
      .set('Authorization', 'Bearer ' + guest.token);
    expect(response.status).toBe(404);
    expect(await _framesOnClose('/ws/room/ABCDEF?token=' + guest.token))
      .toEqual([{ type: 'closing', code: 4004, reason: 'Room not found' }]);
  });

  test.each([false, true])('a rejected player cannot start a cold game from its snapshot (abandoned: %s)', async abandoned => {
    const guest = createGuestSession('Outside player');
    const seat = abandoned ? { playerId: guest.session.sessionId, abandoned: true, isBot: true } : { playerId: 'seated' };
    const query = { select: () => query, eq: () => query, maybeSingle: async () => ({
      data: { id: 'room-id', status: 'in_progress', game_state: { players: [seat] } },
    }) };
    getSupabaseClient.mockReturnValue({ from: () => query });
    const frames = await _framesOnClose('/ws/game/ABCDEF?token=' + guest.token);
    expect(frames.map(frame => frame.code)).toEqual(abandoned ? [4014] : ['PLAYER_NOT_IN_GAME', 4003]);
    expect(getGame('ABCDEF')).toBeFalsy();
  });
});
