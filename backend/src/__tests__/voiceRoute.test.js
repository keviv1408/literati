'use strict';

const express = require('express');
const { once } = require('node:events');
const request = require('supertest');

let mockUser = null;
const mockGetGame = jest.fn();
const mockJoinRoom = jest.fn();
const mockRpc = jest.fn();

jest.mock('../db/supabase', () => ({ getSupabaseClient: () => ({ rpc: mockRpc }) }));

jest.mock('../middleware/auth', () => ({
  requireRegisteredUser: (req, res, next) => {
    if (!mockUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (mockUser.isGuest) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    req.user = mockUser;
    return next();
  },
}));

jest.mock('../game/gameStore', () => ({
  getGame: (...args) => mockGetGame(...args),
}));

jest.mock('../lib/daily', () => ({
  joinRoom: (...args) => mockJoinRoom(...args),
}));

const voiceRouter = require('../routes/voice');
const voiceRoomKey = 'ABC123-0123456789abcdef0123456789abcdef';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/rooms', voiceRouter);
  return app;
}

function buildGame(players = [
  { playerId: 'player-1', displayName: 'Alice', isBot: false, isGuest: false },
  { playerId: 'player-2', displayName: 'Bob', isBot: false, isGuest: false },
]) {
  return {
    roomCode: 'ABC123',
    status: 'active',
    voiceEnabled: true,
    voiceRoomKey,
    players,
  };
}

describe('voice route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = {
      id: 'player-1',
      displayName: 'Alice',
      isGuest: false,
    };
  });

  it('returns 400 for an invalid room code', async () => {
    const app = buildApp();

    const response = await request(app)
      .post('/api/rooms/not-a-code/voice/join')
      .set('Authorization', 'Bearer test-token');

    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/invalid room code/i);
    expect(mockGetGame).not.toHaveBeenCalled();
  });

  it('returns 409 when there is no active game for the room', async () => {
    mockGetGame.mockReturnValue(undefined);
    const app = buildApp();

    const response = await request(app)
      .post('/api/rooms/abc123/voice/join')
      .set('Authorization', 'Bearer test-token');

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('Voice unavailable');
    expect(mockGetGame).toHaveBeenCalledWith('ABC123');
    expect(mockJoinRoom).not.toHaveBeenCalled();
  });

  it('returns 403 when the requester is not a player in the game', async () => {
    mockGetGame.mockReturnValue(
      buildGame([
        { playerId: 'player-2', displayName: 'Bob', isBot: false },
      ]),
    );

    const app = buildApp();
    const response = await request(app)
      .post('/api/rooms/ABC123/voice/join')
      .set('Authorization', 'Bearer test-token');

    expect(response.status).toBe(403);
    expect(response.body.error).toBe('Forbidden');
    expect(mockJoinRoom).not.toHaveBeenCalled();
  });

  it('mints a Daily join session for a matching player', async () => {
    mockGetGame.mockReturnValue(buildGame());
    mockJoinRoom.mockResolvedValue({
      roomName: voiceRoomKey,
      roomUrl: `https://literati.daily.co/${voiceRoomKey}`,
      meetingToken: 'token-123',
      expiresAt: '2026-03-16T10:00:00.000Z',
    });

    const app = buildApp();
    const response = await request(app)
      .post('/api/rooms/abc123/voice/join')
      .set('Authorization', 'Bearer test-token');

    expect(response.status).toBe(200);
    expect(response.body.meetingToken).toBe('token-123');
    expect(mockJoinRoom).toHaveBeenCalledWith({
      voiceRoomKey,
      userId: 'player-1',
      silencedNow: expect.any(Function),
    }, expect.any(AbortSignal));
  });

  it.each([
    ['disabled', { voiceEnabled: false }],
    ['legacy', { voiceEnabled: undefined }],
    ['missing voice room key', { voiceRoomKey: null }],
    ['completed', { status: 'completed' }],
    ['abandoned', { status: 'abandoned' }],
    ['solo with bots', { players: [
      { playerId: 'player-1', isBot: false, isGuest: false },
      { playerId: 'bot-1', isBot: true, isGuest: false },
    ] }],
    ['one account with a guest and a bot', { players: [
      { playerId: 'player-1', isBot: false, isGuest: false },
      { playerId: 'guest-1', isBot: false, isGuest: true },
      { playerId: 'bot-1', isBot: true, isGuest: false },
    ] }],
  ])('rejects a %s game before reserving any allowance', async (_, overrides) => {
    mockGetGame.mockReturnValue({ ...buildGame(), ...overrides });
    const response = await request(buildApp()).post('/api/rooms/ABC123/voice/join');
    expect(response.status).toBe(409);
    expect(mockJoinRoom).not.toHaveBeenCalled();
  });

  it('rejects guests before trying to mint a token', async () => {
    mockUser = {
      sessionId: 'guest-player-1',
      displayName: 'Guest Alice',
      isGuest: true,
    };
    mockGetGame.mockReturnValue(
      buildGame([
        { playerId: 'guest-player-1', displayName: 'Guest Alice', isBot: false },
      ]),
    );
    const app = buildApp();
    const response = await request(app)
      .post('/api/rooms/ABC123/voice/join')
      .set('Authorization', 'Bearer guest-token');

    expect(response.status).toBe(403);
    expect(mockJoinRoom).not.toHaveBeenCalled();
  });

  it.each([
    ['available', 'There is not enough time left in the monthly voice allowance.'],
    ['reserved', 'There is not enough time left in the monthly voice allowance.'],
    ['exhausted', 'Literati has used all its voice minutes for this month. You can still play. Voice chat returns next month.'],
    [null, 'There is not enough time left in the monthly voice allowance.'],
  ])('explains a denied voice join with pool status %s', async (status, message) => {
    mockRpc.mockResolvedValue({ data: status });
    mockGetGame.mockReturnValue(buildGame());
    mockJoinRoom.mockResolvedValue(null);

    const response = await request(buildApp())
      .post('/api/rooms/ABC123/voice/join')
      .set('Authorization', 'Bearer test-token');

    expect(response.status).toBe(429);
    expect(response.body.error).toBe('Voice allowance exhausted');
    expect(response.body.message).toBe(message);
    expect(response.body).not.toHaveProperty('meetingToken');
  });

  it('signals cancellation to the join handler when the HTTP client leaves', async () => {
    mockGetGame.mockReturnValue(buildGame());
    const started = new Promise(resolve => {
      mockJoinRoom.mockImplementationOnce((_player, signal) => {
        resolve(signal);
        return once(signal, 'abort').then(() => null);
      });
    });
    const server = buildApp().listen(0, '127.0.0.1');
    const client = new AbortController();
    try {
      await once(server, 'listening');
      const response = fetch(`http://127.0.0.1:${server.address().port}/api/rooms/ABC123/voice/join`, {
        method: 'POST', signal: client.signal,
      });
      const signal = await started;
      const disconnected = once(signal, 'abort');
      client.abort();
      await expect(response).rejects.toMatchObject({ name: 'AbortError' });
      await disconnected;
    } finally {
      client.abort();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('surfaces Daily configuration failures as 503', async () => {
    mockGetGame.mockReturnValue(buildGame());
    mockJoinRoom.mockRejectedValue(
      Object.assign(new Error('Daily is not configured'), { statusCode: 503 }),
    );

    const app = buildApp();
    const response = await request(app)
      .post('/api/rooms/ABC123/voice/join')
      .set('Authorization', 'Bearer test-token');

    expect(response.status).toBe(503);
    expect(response.body.error).toBe('Voice unavailable');
    expect(response.body.message).toMatch(/configured/i);
  });
});
