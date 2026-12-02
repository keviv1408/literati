'use strict';

const { _setSupabaseClient } = require('../db/supabase');
const { _clearRoomCache, joinRoom } = require('../lib/daily');

const player = {
  voiceRoomKey: 'ABC123-0123456789abcdef0123456789abcdef',
  userId: '759b5497-d4e0-4f03-9233-870bddd0c595',
  userName: 'Alice',
};
const roomName = player.voiceRoomKey;
const room = {
  name: roomName,
  url: `https://literati.daily.co/${roomName}`,
  privacy: 'private',
  config: { enforce_unique_user_ids: true },
};
const rpc = jest.fn();
const fetchMock = jest.fn();
const claimId = '6305723e-046f-4a96-ab0d-c70b608b0016';
const originalEnv = process.env;
const originalFetch = global.fetch;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function _window(claim_id = null) {
  return { expires_at: Math.floor(Date.now() / 1000) + 700, claim_id };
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
    const pending = _window(claimId);
    const expiry = pending.expires_at;
    rpc.mockResolvedValueOnce({ data: pending, error: null });
    rpc.mockResolvedValueOnce({ data: true, error: null });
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
      p_room_code: player.voiceRoomKey,
    });
    expect(rpc).toHaveBeenCalledWith('finish_voice_window', {
      p_claim_id: claimId,
      p_issued: true,
    });
    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe('https://api.daily.co/v1/meeting-tokens');
    expect(JSON.parse(options.body).properties).toMatchObject({
      room_name: roomName,
      user_id: player.userId,
      exp: expiry,
      eject_at_token_exp: true,
      start_audio_off: false,
      start_video_off: true,
      permissions: { canSend: ['audio'] },
    });
  });

  it('reuses the call on rejoin and switches both room and reservation when the roster changes', async () => {
    const changedKey = 'ABC123-abcdef0123456789abcdef0123456789';
    rpc.mockResolvedValue({ data: _window(), error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'first' }))
      .mockResolvedValueOnce(jsonResponse({ token: 'rejoin' }))
      .mockResolvedValueOnce(jsonResponse({ ...room, name: changedKey, url: `https://literati.daily.co/${changedKey}` }))
      .mockResolvedValueOnce(jsonResponse({ token: 'new-lineup' }));

    await joinRoom(player);
    await joinRoom(player);
    const changed = await joinRoom({ ...player, voiceRoomKey: changedKey });
    expect(changed.roomName).toBe(changedKey);
    const tokens = fetchMock.mock.calls.filter(([url]) => url.endsWith('/meeting-tokens'));
    expect(tokens.map(([, options]) => JSON.parse(options.body).properties.room_name))
      .toEqual([roomName, roomName, changedKey]);
    expect(rpc.mock.calls.map(([, args]) => args.p_room_code)).toEqual([roomName, roomName, changedKey]);
  });

  it('upgrades an existing room to allow one connection per user', async () => {
    rpc.mockResolvedValue({ data: _window(), error: null });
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
    rpc.mockResolvedValue({ data: _window(), error: null });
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

  it('does not mint a Daily token when there is no allowance left', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(room));
    rpc.mockResolvedValue({ data: null, error: null });
    await expect(joinRoom(player)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not mint a Daily token if the database quota check fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(room));
    rpc.mockResolvedValue({ data: null, error: { message: 'quota check failed' } });
    await expect(joinRoom(player)).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not reserve allowance if Daily rejects the room lookup', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Bad API key' }, 401));

    await expect(joinRoom(player)).rejects.toMatchObject({ statusCode: 502 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('skips the reservation if the client disconnects during room setup', async () => {
    const client = new AbortController();
    fetchMock.mockImplementationOnce(() => {
      client.abort();
      return jsonResponse(room);
    });
    await expect(joinRoom(player, client.signal)).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([claimId, null])('cancels token issuance on disconnect and releases only its own claim (%s)', async (claim) => {
    const client = new AbortController();
    rpc.mockResolvedValueOnce({ data: _window(claim), error: null });
    rpc.mockResolvedValue({ data: true, error: null });
    fetchMock.mockResolvedValueOnce(jsonResponse(room)).mockImplementationOnce((_url, { signal }) => {
      client.abort();
      signal.throwIfAborted();
    });
    await expect(joinRoom(player, client.signal)).rejects.toThrow();
    if (claim) {
      expect(rpc).toHaveBeenLastCalledWith('finish_voice_window', { p_claim_id: claim, p_issued: false });
    } else {
      expect(rpc).toHaveBeenCalledTimes(1);
    }
  });

  it('releases a new reservation when the token request times out', async () => {
    rpc.mockResolvedValueOnce({ data: _window(claimId), error: null });
    rpc.mockResolvedValueOnce({ data: true, error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(room))
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));

    await expect(joinRoom(player)).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
    expect(rpc).toHaveBeenLastCalledWith('finish_voice_window', {
      p_claim_id: claimId,
      p_issued: false,
    });
  });

  it('preserves a previously confirmed reservation when Daily rate limits a rejoin', async () => {
    rpc.mockResolvedValueOnce({ data: _window(), error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ error: 'Rate limited' }, 429));

    await expect(joinRoom(player)).rejects.toMatchObject({ statusCode: 502 });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('asks the player to retry while another join owns the reservation', async () => {
    rpc.mockResolvedValueOnce({ data: { retry: true }, error: null });
    fetchMock.mockResolvedValueOnce(jsonResponse(room));

    await expect(joinRoom(player)).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('withholds the token if the reservation can no longer be confirmed', async () => {
    rpc.mockResolvedValueOnce({ data: _window(claimId), error: null });
    rpc.mockResolvedValueOnce({ data: false, error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await expect(joinRoom(player)).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenLastCalledWith('finish_voice_window', {
      p_claim_id: claimId,
      p_issued: true,
    });
  });
});
