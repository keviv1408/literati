'use strict';

const express = require('express');
const request = require('supertest');

let mockUser = null;
const mockGetGame = jest.fn();
const mockJoinRoom = jest.fn();
const mockResolveSpectatorToken = jest.fn();
const mockReadTableVoice = jest.fn();

jest.mock('../middleware/auth', () => ({
  optionalAuth: (req, res, next) => {
    req.user = req.get('Authorization')?.startsWith('Bearer ') ? mockUser : null;
    next();
  },
  requireAuth: (req, res, next) => {
    if (!mockUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    req.user = mockUser;
    return next();
  },
}));

jest.mock('../game/gameSocketServer', () => ({
  resolveSpectatorToken: (...args) => mockResolveSpectatorToken(...args),
}));

jest.mock('../lib/tableVoice', () => ({
  readTableVoice: (...args) => mockReadTableVoice(...args),
}));

jest.mock('../game/gameStore', () => ({
  getGame: (...args) => mockGetGame(...args),
}));

jest.mock('../lib/daily', () => ({
  joinRoom: (...args) => mockJoinRoom(...args),
}));

const voiceRouter = require('../routes/voice');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/rooms', voiceRouter);
  return app;
}

function buildGame(players) {
  return {
    roomCode: 'ABC123',
    status: 'active',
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
    mockGetGame.mockReturnValue(
      buildGame([
        { playerId: 'player-1', displayName: 'Alice', isBot: false },
        { playerId: 'player-2', displayName: 'Bob', isBot: false },
      ]),
    );
    mockJoinRoom.mockResolvedValue({
      roomName: 'literati-voice-ABC123',
      roomUrl: 'https://literati.daily.co/literati-voice-ABC123',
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
      roomCode: 'ABC123',
      userId: 'player-1',
      userName: 'Alice',
    });
  });

  it('uses the guest session id for guest players', async () => {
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
    mockJoinRoom.mockResolvedValue({
      roomName: 'literati-voice-ABC123',
      roomUrl: 'https://literati.daily.co/literati-voice-ABC123',
      meetingToken: 'token-123',
      expiresAt: '2026-03-16T10:00:00.000Z',
    });

    const app = buildApp();
    const response = await request(app)
      .post('/api/rooms/ABC123/voice/join')
      .set('Authorization', 'Bearer guest-token');

    expect(response.status).toBe(200);
    expect(mockJoinRoom).toHaveBeenCalledWith({
      roomCode: 'ABC123',
      userId: 'guest-player-1',
      userName: 'Guest Alice',
    });
  });

  it('surfaces Daily configuration failures as 503', async () => {
    mockGetGame.mockReturnValue(
      buildGame([
        { playerId: 'player-1', displayName: 'Alice', isBot: false },
      ]),
    );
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

describe('table voice recordings', () => {
  const players = [
    { playerId: 'player-1', isBot: false },
    { playerId: 'bot-1', isBot: true },
  ];
  const spectatorToken = '0123456789ABCDEF0123456789ABCDEF';

  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = null;
    mockGetGame.mockReturnValue(buildGame(players));
    mockReadTableVoice.mockResolvedValue({ 'Alice asks Bob': 'YQ==' });
    mockResolveSpectatorToken.mockImplementation(async (room, token) =>
      room === 'ABC123' && token === spectatorToken ? { code: room } : null);
  });

  it('returns the pack with a spectator link for the requested room', async () => {
    const response = await request(buildApp()).get('/api/rooms/abc123/table-voice/mp3')
      .set('Authorization', 'Spectator ' + spectatorToken);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(response.body).toEqual({ 'Alice asks Bob': 'YQ==' });
    expect(mockResolveSpectatorToken).toHaveBeenCalledWith('ABC123', spectatorToken);
    expect(mockReadTableVoice).toHaveBeenCalledWith(players, 'ABC123');
  });

  it('returns an empty pack to older PCM players after checking membership', async () => {
    const app = buildApp();
    const denied = await request(app).get('/api/rooms/ABC123/table-voice');
    expect(denied.status).toBe(401);
    mockUser = { id: 'player-1' };
    const response = await request(app).get('/api/rooms/ABC123/table-voice')
      .set('Authorization', 'Bearer test-token');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({});
    expect(mockReadTableVoice).not.toHaveBeenCalled();
  });

  it('rejects the same spectator token in another room', async () => {
    const response = await request(buildApp()).get('/api/rooms/XYZ789/table-voice/mp3')
      .set('Authorization', 'Spectator ' + spectatorToken);
    expect(response.status).toBe(403);
    expect(mockReadTableVoice).not.toHaveBeenCalled();
  });

  it('keeps voice chat restricted to players', async () => {
    const response = await request(buildApp()).post('/api/rooms/ABC123/voice/join')
      .set('Authorization', 'Spectator ' + spectatorToken);
    expect(response.status).toBe(401);
    expect(mockJoinRoom).not.toHaveBeenCalled();
  });

  it.each([
    [null, 401],
    [{ id: 'outsider' }, 403],
    [{ id: 'bot-1' }, 403],
    [{ id: 'player-1' }, 200],
    [{ isGuest: true, sessionId: 'player-1' }, 200],
  ])('checks player membership for %j', async (user, status) => {
    mockUser = user;
    const response = await request(buildApp()).get('/api/rooms/ABC123/table-voice/mp3')
      .set('Authorization', 'Bearer test-token');
    expect(response.status).toBe(status);
    expect(mockReadTableVoice).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    expect(mockResolveSpectatorToken).not.toHaveBeenCalled();
  });
});
