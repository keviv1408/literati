'use strict';

const { _setSupabaseClient } = require('../db/supabase');
const { _clearRoomCache, ejectPlayers, getVoiceBalance, joinRoom, limitSession, sessionsIn } = require('../lib/daily');

const player = {
  voiceRoomKey: 'ABC123-0123456789abcdef0123456789abcdef',
  userId: '759b5497-d4e0-4f03-9233-870bddd0c595',
  silencedNow: () => [],
};
const otherId = 'b13e7e2e-b80a-4650-9412-5e772c181a9f';
const roomName = player.voiceRoomKey;
const room = {
  name: roomName,
  url: `https://literati.daily.co/${roomName}`,
  privacy: 'private',
  // Daily never returns sfu_switchover.
  config: { enforce_unique_user_ids: true, enable_adaptive_simulcast: true },
};
const ROOM_PROPERTIES = { enforce_unique_user_ids: true, enable_adaptive_simulcast: true, sfu_switchover: 0.5 };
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
    _setSupabaseClient({ rpc: (name, args) =>
      name === 'unsettled_voice_windows' ? Promise.resolve({ data: [], error: null }) : rpc(name, args),
    });
    global.fetch = fetchMock;
    process.env = { ...originalEnv, DAILY_API_KEY: 'test-key', DAILY_DOMAIN: 'literati.daily.co' };
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    _setSupabaseClient(null);
  });

  it('limits token admission and bounds the connected call separately', async () => {
    const pending = { ..._window(claimId), call_seconds: 10780 };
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

    expect(rpc).toHaveBeenCalledWith('reserve_metered_voice_window', {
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
      user_name: 'Player',
      exp: expiry,
      eject_at_token_exp: false,
      eject_after_elapsed: 10780,
      start_audio_off: false,
      start_video_off: true,
      permissions: { canSend: ['audio'] },
    });
  });

  it('uses one absolute cutoff when the player has 21 seconds left', async () => {
    const expiry = Math.floor(Date.now() / 1000) + 21;
    rpc.mockResolvedValueOnce({ data: { expires_at: expiry, claim_id: claimId } })
      .mockResolvedValueOnce({ data: true });
    fetchMock.mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'final-seconds' }));

    await joinRoom(player);
    const properties = JSON.parse(fetchMock.mock.calls[1][1].body).properties;
    expect(properties.exp).toBe(expiry);
    expect(properties.eject_at_token_exp).toBe(true);
    expect(properties.eject_after_elapsed).toBeUndefined();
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

  it('recovers the player’s two minutes from meeting history', async () => {
    _setSupabaseClient({ rpc });
    const now = Math.floor(Date.now() / 1000);
    const window = { room_code: roomName, account_id: player.userId, grant_id: claimId,
      started_at: now - 125, expires_at: now + 1200 };
    rpc.mockResolvedValueOnce({ data: [window] }).mockResolvedValueOnce({ data: null })
      .mockResolvedValueOnce({ data: { remainingSeconds: 3480, totalSeconds: 3600 } });
    const participant = { participant_id: claimId, user_id: player.userId, join_time: now - 122, duration: 120 };
    fetchMock.mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ data: [{ participants: [participant, { ...participant, user_id: 'other' }] }] }));
    await expect(getVoiceBalance(player.userId)).resolves.toEqual({ remainingSeconds: 3480, totalSeconds: 3600 });
    expect(rpc).toHaveBeenCalledWith('reconcile_voice_history', {
      p_grant_id: claimId, p_calls: [{ session_id: claimId, joined_at: now - 122, duration: 120 }],
    });
  });

  it('keeps a live call open when recovering missing events', async () => {
    _setSupabaseClient({ rpc });
    const now = Math.floor(Date.now() / 1000);
    rpc.mockResolvedValueOnce({ data: [{ grant_id: claimId, room_code: roomName, account_id: player.userId,
      started_at: now - 122, expires_at: now + 1200 }] }).mockResolvedValueOnce({ data: claimId })
      .mockResolvedValueOnce({ data: { remainingSeconds: 3480, totalSeconds: 3600 } });
    fetchMock.mockResolvedValueOnce(jsonResponse({ [roomName]: [{ userId: player.userId, id: claimId,
      duration: 120, joinTime: new Date((now - 120) * 1000).toISOString() }] }));
    await getVoiceBalance(player.userId);
    expect(rpc).toHaveBeenCalledWith('record_voice_participation', {
      p_account_id: player.userId, p_session_id: claimId, p_room_code: roomName, p_joined_at: now - 120, p_duration: null,
      p_observed_seconds: 120,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('settles an older grant when presence belongs to a newer call in the same room', async () => {
    _setSupabaseClient({ rpc });
    const now = Math.floor(Date.now() / 1000);
    const older = { grant_id: 'older', room_code: roomName, account_id: player.userId,
      started_at: now - 240, expires_at: now + 900 };
    const newer = { ...older, grant_id: 'newer', started_at: now - 125 };
    rpc.mockResolvedValueOnce({ data: [older, newer] }).mockResolvedValueOnce({ data: 'newer' })
      .mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: 'newer' })
      .mockResolvedValueOnce({ data: { remainingSeconds: 3480, totalSeconds: 3600 } });
    fetchMock.mockResolvedValueOnce(jsonResponse({ [roomName]: [{ userId: player.userId, id: claimId,
      duration: 120, joinTime: new Date((now - 120) * 1000).toISOString() }] }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }));

    await getVoiceBalance(player.userId);
    expect(rpc).toHaveBeenCalledWith('reconcile_voice_history', { p_grant_id: 'older', p_calls: [] });
    expect(rpc).not.toHaveBeenCalledWith('reconcile_voice_history', expect.objectContaining({ p_grant_id: 'newer' }));
  });

  it.each([
    ['private', { privacy: 'public' }],
    ['limited to one connection per user', { config: { enable_adaptive_simulcast: true } }],
    ['kept on Daily\'s servers', { config: { enforce_unique_user_ids: true } }],
  ])('upgrades an existing room that is not %s', async (_what, current) => {
    rpc.mockResolvedValue({ data: _window(), error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ ...room, ...current }))
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await joinRoom(player);

    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe(`https://api.daily.co/v1/rooms/${roomName}`);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({ privacy: 'private', properties: ROOM_PROPERTIES });
  });

  it('upgrades a room that someone else created a moment earlier', async () => {
    rpc.mockResolvedValue({ data: _window(), error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: 'Already exists' }, 409))
      .mockResolvedValueOnce(jsonResponse({ ...room, config: {} }))
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await joinRoom(player);
    expect(JSON.parse(fetchMock.mock.calls[3][1].body).properties).toEqual(ROOM_PROPERTIES);
  });

  it('creates new rooms with one connection per user, on Daily\'s servers', async () => {
    rpc.mockResolvedValue({ data: _window(), error: null });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(jsonResponse(room))
      .mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await joinRoom(player);

    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe('https://api.daily.co/v1/rooms');
    expect(JSON.parse(options.body)).toMatchObject({ privacy: 'private', properties: ROOM_PROPERTIES });
  });

  it('puts whom a player may not hear in the token', async () => {
    rpc.mockResolvedValue({ data: _window(), error: null });
    fetchMock.mockResolvedValueOnce(jsonResponse(room)).mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));
    await joinRoom({ ...player, silencedNow: () => [otherId] });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).properties.permissions).toEqual({
      canSend: ['audio'], canReceive: { base: true, byUserId: { [otherId]: false } },
    });
  });

  it('joins with available allowance even when Daily history is unavailable', async () => {
    _setSupabaseClient({ rpc: (name, args) => {
      if (name === 'unsettled_voice_windows') throw new Error('history unavailable');
      return rpc(name, args);
    } });
    rpc.mockResolvedValueOnce({ data: _window(claimId) }).mockResolvedValueOnce({ data: true });
    fetchMock.mockResolvedValueOnce(jsonResponse(room)).mockResolvedValueOnce(jsonResponse({ token: 'daily-token' }));

    await expect(joinRoom(player)).resolves.toMatchObject({ meetingToken: 'daily-token' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('requires a successful quota retry before issuing a token from recovered time', async () => {
    _setSupabaseClient({ rpc });
    rpc.mockResolvedValueOnce({ data: null })
      .mockResolvedValueOnce({ data: [{ grant_id: claimId, room_code: roomName, account_id: player.userId,
        started_at: 1, expires_at: 60 }] })
      .mockResolvedValueOnce({ data: null })
      .mockResolvedValueOnce({ data: null });
    fetchMock.mockResolvedValueOnce(jsonResponse(room)).mockResolvedValueOnce(jsonResponse({ data: [] }));

    await expect(joinRoom(player)).resolves.toBeNull();
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['reserve_metered_voice_window', 'unsettled_voice_windows',
      'reconcile_voice_history', 'reserve_metered_voice_window']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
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

  it.each([claimId, null])('asks for no token when the player lost voice meanwhile, and releases only its own claim (%s)', async (claim) => {
    rpc.mockResolvedValueOnce({ data: _window(claim), error: null });
    rpc.mockResolvedValue({ data: true, error: null });
    fetchMock.mockResolvedValueOnce(jsonResponse(room));
    const silencedNow = jest.fn(() => { throw new Error('No voice'); });
    await expect(joinRoom({ ...player, silencedNow })).rejects.toThrow('No voice');
    expect(silencedNow).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (claim) expect(rpc).toHaveBeenLastCalledWith('finish_voice_window', { p_claim_id: claim, p_issued: false });
    else expect(rpc).toHaveBeenCalledTimes(1);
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

  it('lists who is in a call, also in one that Daily does not have', async () => {
    const present = [{ id: 'session-1', userId: player.userId }, { id: 'session-2', userId: otherId }];
    fetchMock.mockResolvedValueOnce(jsonResponse({ total_count: 2, data: present })).mockResolvedValueOnce(jsonResponse({}, 404))
      .mockResolvedValueOnce(jsonResponse({}));
    await expect(sessionsIn(roomName)).resolves.toEqual(present);
    expect(fetchMock.mock.lastCall).toEqual([`https://api.daily.co/v1/rooms/${roomName}/presence`, expect.objectContaining({ method: 'GET' })]);
    await expect(sessionsIn(roomName)).resolves.toEqual([]);
    await expect(sessionsIn(roomName)).rejects.toMatchObject({ statusCode: 503 });
  });

  it.each([[[otherId], { [otherId]: false }], [[], {}]])('tells one session whom it must not hear (%j)', async (silencedIds, byUserId) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'sent' }));
    await limitSession(roomName, 'session-1', silencedIds);
    const [url, { method, body }] = fetchMock.mock.lastCall;
    expect([method, url]).toEqual(['POST', `https://api.daily.co/v1/rooms/${roomName}/update-permissions`]);
    expect(JSON.parse(body)).toEqual({ data: { 'session-1': { canReceive: { base: true, byUserId } } } });
  });

  it.each([400, 404, 429])('passes on that Daily refused a session, with %i', async (status) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'no' }, status));
    await expect(limitSession(roomName, 'session-1', [])).rejects.toMatchObject({ upstreamStatus: status });
  });

  it('ejects without a ban, and passes a refusal on', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ejectedIds: [] })).mockResolvedValueOnce(jsonResponse({ error: 'no' }, 400));
    await ejectPlayers(roomName, [player.userId]);
    const [url, { method, body }] = fetchMock.mock.calls[0];
    expect([method, url, JSON.parse(body)]).toEqual(['POST', `https://api.daily.co/v1/rooms/${roomName}/eject`, { user_ids: [player.userId] }]);
    await expect(ejectPlayers(roomName, [player.userId])).rejects.toMatchObject({ upstreamStatus: 400 });
  });
});
