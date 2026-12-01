'use strict';

const { _setSupabaseClient } = require('../db/supabase');
const { _clearRoomCache, joinRoom } = require('../lib/daily');

const player = {
  roomCode: 'ABC123',
  userId: '759b5497-d4e0-4f03-9233-870bddd0c595',
  userName: 'Alice',
};
const roomName = 'literati-voice-ABC123';
const room = {
  name: roomName,
  url: `https://literati.daily.co/${roomName}`,
  privacy: 'private',
  config: { enforce_unique_user_ids: true },
};
const rpc = jest.fn();
const fetchMock = jest.fn();
const originalEnv = process.env;
const originalFetch = global.fetch;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Daily voice window', () => {
  beforeEach(() => {
    rpc.mockReset();
    fetchMock.mockReset();
    _clearRoomCache();
    _setSupabaseClient({ rpc });
    global.fetch = fetchMock;
    process.env = { ...originalEnv, DAILY_API_KEY: 'test-key', DAILY_DOMAIN: 'literati.daily.co' };
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    _setSupabaseClient(null);
  });

  it('uses the database expiry and ejects the player when it arrives', async () => {
    const expiry = Math.floor(Date.now() / 1000) + 700;
    rpc.mockResolvedValue({ data: expiry, error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await expect(joinRoom(player)).resolves.toEqual({
      roomName,
      roomUrl: room.url,
      meetingToken: 'daily-token',
      expiresAt: new Date(expiry * 1000).toISOString(),
    });

    expect(rpc).toHaveBeenCalledWith('reserve_voice_window', {
      p_account_id: player.userId,
      p_room_code: player.roomCode,
    });
    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe('https://api.daily.co/v1/meeting-tokens');
    expect(JSON.parse(options.body).properties).toMatchObject({
      room_name: roomName,
      user_id: player.userId,
      exp: expiry,
      eject_at_token_exp: true,
      permissions: { canSend: ['audio'] },
    });
  });

  it('upgrades an existing room to allow one connection per user', async () => {
    rpc.mockResolvedValue({ data: Math.floor(Date.now() / 1000) + 700, error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ ...room, config: {} }))
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await joinRoom(player);

    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe(`https://api.daily.co/v1/rooms/${roomName}`);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({
      privacy: 'private',
      properties: { enforce_unique_user_ids: true },
    });
  });

  it('creates new rooms with one connection per user', async () => {
    rpc.mockResolvedValue({ data: Math.floor(Date.now() / 1000) + 700, error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await joinRoom(player);

    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe('https://api.daily.co/v1/rooms');
    expect(JSON.parse(options.body)).toMatchObject({
      privacy: 'private',
      properties: { enforce_unique_user_ids: true },
    });
  });

  it('does not contact Daily when there is no allowance left', async () => {
    rpc.mockResolvedValue({ data: null, error: null });
    await expect(joinRoom(player)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not contact Daily if the database quota check fails', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'quota check failed' } });
    await expect(joinRoom(player)).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
