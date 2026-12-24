/**
 * @jest-environment jsdom
 */

import { takeCreatedRoomSession } from '@/lib/createdRoomSession';
import { trackEvent } from '@/lib/analytics';
import { createApiErrorReport } from '@/lib/apiErrorReport';
import type { CreateRoomPayload } from '@/types/room';

const mockGetCachedToken = jest.fn<string | null, [string]>();
const mockSaveToken = jest.fn<void, [string, number, string, string | undefined]>();
const mockClearToken = jest.fn<void, []>();
const mockGetSession = jest.fn();

jest.mock('@/lib/analytics', () => ({ trackEvent: jest.fn() }));
jest.mock('@/lib/supabase/client', () => ({ getSupabaseBrowserClient: () => ({ auth: { getSession: mockGetSession } }) }));

jest.mock('@/lib/backendSession', () => ({
  getCachedToken: (...args: [string]) => mockGetCachedToken(...args),
  saveToken: (...args: [string, number, string, string | undefined]) => mockSaveToken(...args),
  clearToken: () => mockClearToken(),
}));

import {
  analyticsApiPath,
  ApiError,
  createMyTaunt,
  createRoom,
  getGameSummary,
  getGuestBearerToken,
  getMyTaunts,
  getProfileByUsername,
  getReturningRoom,
  getRoomByCode,
  joinRoomVoice,
  saveMyTaunt,
  validateSession,
} from '@/lib/api';
import { saveGuestSession } from '@/lib/guestSession';

const payload: CreateRoomPayload = {
  playerCount: 6,
  cardRemovalVariant: 'remove_7s',
};

describe('createRoom', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockGetCachedToken.mockReset();
    mockSaveToken.mockReset();
    mockClearToken.mockReset();
    global.fetch = jest.fn();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('retries once with a fresh guest token after a 401 from a stale cached token', async () => {
    mockGetCachedToken
      .mockReturnValueOnce('stale-guest-token')
      .mockReturnValueOnce(null);

    const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'Unauthorized' }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          token: 'fresh-guest-token',
          session: {
            sessionId: 'guest-session-1',
            displayName: 'Viv',
            avatarId: 'avatar-1',
            isGuest: true,
            expiresAt: 1_900_000_000_000,
          },
          validAvatarIds: [],
          sessionTtlMs: 86_400_000,
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          room: {
            id: 'room-1',
            code: 'ABC123',
            invite_code: 'invite-code',
            host_user_id: null,
            host_guest_id: 'guest-session-1',
            player_count: 6,
            card_removal_variant: 'remove_7s',
            status: 'waiting',
            created_at: '2026-03-16T00:00:00.000Z',
            updated_at: '2026-03-16T00:00:00.000Z',
          },
        }),
      } as Response);

    const result = await createRoom(payload, 'Viv');

    expect(result.room.code).toBe('ABC123');
    expect(takeCreatedRoomSession('ABC123')).toMatchObject({
      bearerToken: 'fresh-guest-token', sessionId: 'guest-session-1',
    });
    expect(mockClearToken).toHaveBeenCalledTimes(1);
    expect(mockSaveToken).toHaveBeenCalledWith(
      'fresh-guest-token',
      1_900_000_000_000,
      'Viv',
      undefined,
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/api/rooms'),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer stale-guest-token',
        }),
      })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('/api/auth/guest'),
      expect.objectContaining({
        method: 'POST',
      })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('/api/rooms'),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer fresh-guest-token',
        }),
      })
    );
  });

  it('does not retry registered-user room creation after a 401', async () => {
    const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Unauthorized' }),
    } as Response);

    await expect(
      createRoom(payload, 'Viv', 'registered-user-jwt')
    ).rejects.toEqual(new ApiError(401, 'Unauthorized', { error: 'Unauthorized' }));

    expect(mockClearToken).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('getGuestBearerToken', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockGetCachedToken.mockReset();
    mockSaveToken.mockReset();
    global.fetch = jest.fn();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  const guestResponse = (token: string) =>
    ({
      ok: true,
      status: 201,
      json: async () => ({
        token,
        session: {
          sessionId: 'guest-session-1',
          displayName: 'Viv',
          avatarId: 'avatar-1',
          isGuest: true,
          expiresAt: 1_900_000_000_000,
        },
        validAvatarIds: ['avatar-1'],
        sessionTtlMs: 86_400_000,
      }),
    }) as Response;

  it('shares one registration between concurrent callers', async () => {
    mockGetCachedToken.mockReturnValue(null);
    const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
    fetchMock.mockResolvedValue(guestResponse('guest-token-1'));

    const [a, b] = await Promise.all([
      getGuestBearerToken('Viv', 'rk'),
      getGuestBearerToken('Viv', 'rk'),
    ]);

    expect(a).toBe('guest-token-1');
    expect(b).toBe('guest-token-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockSaveToken).toHaveBeenCalledTimes(1);
  });

  it('registers again once the previous call has settled', async () => {
    mockGetCachedToken.mockReturnValue(null);
    const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
    fetchMock
      .mockResolvedValueOnce(guestResponse('guest-token-1'))
      .mockResolvedValueOnce(guestResponse('guest-token-2'));

    await expect(getGuestBearerToken('Viv', 'rk')).resolves.toBe('guest-token-1');
    await expect(getGuestBearerToken('Viv', 'rk')).resolves.toBe('guest-token-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not share a registration across different identities', async () => {
    mockGetCachedToken.mockReturnValue(null);
    const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
    fetchMock
      .mockResolvedValueOnce(guestResponse('guest-token-viv'))
      .mockResolvedValueOnce(guestResponse('guest-token-ada'));

    const [viv, ada] = await Promise.all([
      getGuestBearerToken('Viv', 'rk'),
      getGuestBearerToken('Ada', 'rk'),
    ]);

    expect(viv).toBe('guest-token-viv');
    expect(ada).toBe('guest-token-ada');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('getReturningRoom', () => {
  const originalFetch = global.fetch;
  const noRoom = { room: null, hosting: false };
  const timeout = () => new DOMException('Request timed out', 'TimeoutError');
  const registered = (token: string) =>
    ({ ok: true, status: 201, json: async () => ({ token, session: { expiresAt: 1_900_000_000_000 } }) }) as Response;
  const answered = () => ({ ok: true, status: 200, json: async () => noRoom }) as Response;
  let fetchMock: jest.MockedFunction<typeof fetch>;

  beforeEach(() => {
    mockGetCachedToken.mockReset().mockReturnValue(null);
    mockSaveToken.mockReset();
    mockClearToken.mockReset();
    jest.mocked(trackEvent).mockClear();
    fetchMock = global.fetch = jest.fn();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('lets the caller cancel the lookup but not the shared registration', async () => {
    fetchMock.mockResolvedValueOnce(registered('guest-token')).mockResolvedValueOnce(answered());
    const { signal } = new AbortController();
    await expect(getReturningRoom('Viv', 'lookup-key', [], undefined, signal)).resolves.toEqual(noRoom);
    expect(fetchMock.mock.calls[0][1]?.signal).not.toBe(signal);
    expect(fetchMock.mock.calls[1][1]?.signal).toBe(signal);
  });

  it('stops waiting for a registration without breaking its other callers', async () => {
    let register!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise(resolve => { register = resolve; }));
    const lookup = new AbortController();
    const cancelled = getReturningRoom('Viv', 'shared-key', [], undefined, lookup.signal);
    const other = getGuestBearerToken('Viv', 'shared-key');
    lookup.abort();
    await expect(cancelled).rejects.toBe(lookup.signal.reason);

    fetchMock.mockResolvedValueOnce(answered());
    const restarted = getReturningRoom('Viv', 'shared-key', [], undefined, new AbortController().signal);
    register(registered('guest-token'));
    await expect(Promise.all([other, restarted])).resolves.toEqual(['guest-token', noRoom]);
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/api/auth/guest', '/api/rooms/return']);
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('registers afresh after a registration outlasts the lookup', async () => {
    let register!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise(resolve => { register = resolve; }))
      .mockResolvedValueOnce(registered('second-token')).mockResolvedValueOnce(answered());
    const lookup = new AbortController();
    const hung = getReturningRoom('Viv', 'hung-key', [], undefined, lookup.signal);
    const other = getGuestBearerToken('Viv', 'hung-key');
    lookup.abort(timeout());
    await expect(hung).rejects.toBe(lookup.signal.reason);

    await expect(getReturningRoom('Viv', 'hung-key', [], undefined, new AbortController().signal)).resolves.toEqual(noRoom);
    register(registered('first-token'));
    await expect(other).resolves.toBe('first-token');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('also bounds the registration that follows a rejected token', async () => {
    mockGetCachedToken.mockReturnValueOnce('stale-token');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) } as Response)
      .mockReturnValueOnce(new Promise(() => {}));
    const lookup = new AbortController();
    const hung = getReturningRoom('Viv', 'expired-key', [], undefined, lookup.signal);
    while (fetchMock.mock.calls.length < 2) await Promise.resolve();
    lookup.abort(timeout());
    await expect(hung).rejects.toBe(lookup.signal.reason);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('counts a timed-out lookup and skips a cancelled one', async () => {
    fetchMock.mockImplementation((_url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }));
    for (const reason of [undefined, timeout()]) {
      const lookup = new AbortController();
      const pending = getReturningRoom('Ada', 'account-id', [], 'account-token', lookup.signal);
      lookup.abort(reason);
      await expect(pending).rejects.toBe(lookup.signal.reason);
    }
    expect(jest.mocked(trackEvent).mock.calls).toEqual([
      ['api_error', { path: '/api/rooms/return', status: 0, method: 'POST' }],
    ]);
  });
});

describe('joinRoomVoice', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('uses the registered seat token and lets navigation cancel the request', async () => {
    const credentials = {
      roomName: 'room-abc123',
      roomUrl: 'https://example.daily.co/room-abc123',
      meetingToken: 'meeting-token',
      expiresAt: '2026-11-26T01:00:00.000Z',
    };
    const fetchMock = jest.mocked(global.fetch);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => credentials } as Response);
    const { signal } = new AbortController();
    await expect(joinRoomVoice('abc123', 'registered-user-jwt', signal)).resolves.toEqual(credentials);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/rooms/ABC123/voice/join'), expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer registered-user-jwt' }), signal,
    }));
  });

  it('returns an expired account token error after one request', async () => {
    const fetchMock = jest.mocked(global.fetch);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) } as Response);
    await expect(joinRoomVoice('abc123', 'expired')).rejects.toEqual(new ApiError(401, 'Unauthorized', { error: 'Unauthorized' }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('getRoomByCode', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('passes the abort signal through to fetch', async () => {
    const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ room: { code: 'ABCDEF' } }),
    } as Response);
    const { signal } = new AbortController();

    await getRoomByCode('ABCDEF', signal);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(signal);
  });
});

describe('public pages that show names', () => {
  const originalFetch = global.fetch;
  const request = jest.fn();
  const _sentTokens = () => request.mock.calls.map(([, init]) => init.headers.Authorization);

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '/game/ABC123');
    global.fetch = request.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
    mockGetSession.mockReset().mockResolvedValue({ data: { session: null }, error: null });
    mockGetCachedToken.mockReset().mockReturnValue(null);
  });

  afterAll(() => {
    window.history.replaceState(null, '', '/');
    global.fetch = originalFetch;
  });

  async function _readAll() {
    await getGameSummary('abc123');
    await getProfileByUsername('Asha');
    await getRoomByCode('abc123', undefined, undefined, { asCaller: true });
  }

  it('are asked for without a token by a visitor who has none', async () => {
    await _readAll();
    expect(_sentTokens()).toEqual([undefined, undefined, undefined]);
  });

  it('are asked for as the guest of this browser when nobody is signed in', async () => {
    const { sessionId } = saveGuestSession('Ada');
    mockGetCachedToken.mockReturnValue('guest-token');
    await _readAll();
    expect(_sentTokens()).toEqual(Array(3).fill('Bearer guest-token'));
    expect(mockGetCachedToken).toHaveBeenLastCalledWith('Ada', sessionId);
  });

  // The guest may have moved their blocks to the account, so their old token could show a blocked name.
  it.each([
    ['fails', () => mockGetSession.mockRejectedValue(new Error('offline'))],
    ['returns an error', () => mockGetSession.mockResolvedValue({ data: { session: null }, error: new Error('offline') })],
  ])('are asked for without a token when the account check %s', async (_case, breakCheck) => {
    saveGuestSession('Ada');
    mockGetCachedToken.mockReturnValue('guest-token');
    breakCheck();
    await _readAll();
    expect(_sentTokens()).toEqual([undefined, undefined, undefined]);
  });

  it('are asked for without a token once the account check has taken 2.5 seconds', async () => {
    saveGuestSession('Ada');
    mockGetCachedToken.mockReturnValue('guest-token');
    mockGetSession.mockReturnValue(new Promise(() => {}));
    jest.useFakeTimers();
    try {
      const read = _readAll();
      await jest.advanceTimersByTimeAsync(2499);
      expect(request).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(_sentTokens()).toEqual([undefined]);
      await jest.advanceTimersByTimeAsync(5000);
      await read;
      expect(_sentTokens()).toEqual([undefined, undefined, undefined]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('do not include a room read for a page that shows no name, which waits for no account check', async () => {
    saveGuestSession('Ada');
    mockGetCachedToken.mockReturnValue('guest-token');
    await getRoomByCode('abc123');
    expect(_sentTokens()).toEqual([undefined]);
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it('are asked for as the account, but as the guest in a game that a guest plays on in after signing in', async () => {
    saveGuestSession('Ada');
    mockGetCachedToken.mockReturnValue('guest-token');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'account-token' } }, error: null });
    await _readAll();
    window.sessionStorage.setItem('literati_guest_game', '/game/ABC123');
    await _readAll();
    expect(_sentTokens()).toEqual([...Array(3).fill('Bearer account-token'), ...Array(3).fill('Bearer guest-token')]);
  });
});

it('requests the equipped avatar’s taunts with the account token', async () => {
  const originalFetch = global.fetch;
  const request = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ slots: [] }) });
  try {
    global.fetch = request;
    await getMyTaunts('account-token', 'avatar-14');
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/api\/taunts\/me\?avatarId=avatar-14$/), expect.objectContaining({
      method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer account-token' }),
    }));
  } finally { global.fetch = originalFetch; }
});

it('appends via POST and removes an arbitrary saved slot via PUT', async () => {
  const original = global.fetch;
  const request = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ slot: {} }) });
  try {
    global.fetch = request;
    await createMyTaunt('account-token', 'denied', { text: 'No!', avatarId: 'avatar-13' });
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/api\/taunts\/me\/denied$/), expect.objectContaining({
      method: 'POST', body: JSON.stringify({ text: 'No!', avatarId: 'avatar-13' }),
    }));
    await saveMyTaunt('account-token', 'denied', 42, { text: '', avatarId: 'avatar-13' });
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/api\/taunts\/me\/denied\/42$/), expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ text: '', avatarId: 'avatar-13' }),
    }));
    jest.mocked(trackEvent).mockClear();
    request.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({ code: 'monthly_recording_limit' }) });
    await expect(createMyTaunt('account-token', 'denied', { text: 'No!', avatarId: 'avatar-13' })).rejects.toMatchObject({ status: 429 });
    expect(trackEvent).not.toHaveBeenCalled();
  } finally { global.fetch = original; }
});

it.each([
  ['/api/rooms/ABC123/voice/join', '/api/rooms/:code/voice/join'],
  ['/api/rooms/ABC123/abandon', '/api/rooms/:code/abandon'],
  ['/api/rooms/invite/secret?token=private', '/api/rooms/invite/:inviteCode'],
  ['/api/stats/game-summary/ABC123', '/api/stats/game-summary/:code'],
  ['/api/stats/profile/by-username/Ada%20L', '/api/stats/profile/by-username/:username'],
  ['/api/stats/profile/account-id', '/api/stats/profile/:id'],
  ['/api/rewards/seen/player-item', '/api/rewards/seen/:id'],
  ['/api/taunts/me/denied', '/api/taunts/me/:outcome'],
  ['/api/taunts/me/given/1', '/api/taunts/me/:outcome/:slot'],
  ['/api/stats/leaderboard?offset=13', '/api/stats/leaderboard'],
  ['/api/private/new-endpoint/secret', '/api/:unknown'],
])('reports only the template for %s', (path, expected) => expect(analyticsApiPath(path)).toBe(expected));

it('reports sanitized HTTP and network errors without changing what callers catch', async () => {
  const fetch = global.fetch;
  jest.mocked(trackEvent).mockClear();
  try {
    const offline = new Error('private network details');
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false, status: 403, json: async () => ({ error: 'private user details' }),
    }).mockRejectedValueOnce(offline);
    await expect(joinRoomVoice('ABC123', 'secret')).rejects.toMatchObject({ status: 403 });
    await expect(getRoomByCode('ABC123')).rejects.toBe(offline);
    expect(jest.mocked(trackEvent).mock.calls).toEqual([
      ['api_error', { path: '/api/rooms/:code', method: 'GET', status: 0 }],
    ]);
  } finally {
    global.fetch = fetch;
  }
});

it('reports exhausted operations independently and stays silent for recovered retries and expected responses', async () => {
  const original = global.fetch;
  const request = jest.fn();
  global.fetch = request;
  jest.mocked(trackEvent).mockClear();
  async function lookup(statuses: number[]) {
    const errors = createApiErrorReport();
    for (const status of statuses) {
      request.mockResolvedValueOnce({ ok: status === 200, status, json: async () => ({}) });
      try {
        await getRoomByCode('ABC123', undefined, errors.record);
        return;
      } catch {}
    }
    errors.finish();
    errors.finish();
  }
  try {
    await lookup([503, 200]);
    await lookup([503, 404]);
    await lookup([401]);
    expect(trackEvent).not.toHaveBeenCalled();
    await lookup([502, 503]);
    await lookup([503, 503]);
    await lookup([405]);
    expect(jest.mocked(trackEvent).mock.calls.map(([, props]) => props?.status)).toEqual([503, 503, 405]);
  } finally {
    global.fetch = original;
  }
});

it('gives up on a session check or a guest registration that never answers', async () => {
  const fetch = global.fetch;
  const deadline = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('Request timed out', 'TimeoutError')));
  mockGetCachedToken.mockReset().mockReturnValue(null);
  try {
    global.fetch = jest.fn((_url, init) => init?.signal?.aborted ? Promise.reject(init.signal.reason) : new Promise(() => {})) as typeof fetch;
    await expect(validateSession('token', () => {})).rejects.toHaveProperty('name', 'TimeoutError');
    await expect(getGuestBearerToken('Viv', 'silent-key', () => {})).rejects.toHaveProperty('name', 'TimeoutError');
    expect(deadline.mock.calls).toEqual([[15_000], [60_000]]);
  } finally {
    global.fetch = fetch;
    deadline.mockRestore();
  }
});

it('counts a timed-out request and skips a request cancelled when leaving the page', async () => {
  const fetch = global.fetch;
  jest.mocked(trackEvent).mockClear();
  try {
    global.fetch = jest.fn((_url, init) => Promise.reject(init.signal.reason));
    const deadline = AbortSignal.abort(new DOMException('Request timed out', 'TimeoutError'));
    await expect(getRoomByCode('ABC123', deadline)).rejects.toBe(deadline.reason);
    const navigation = AbortSignal.abort();
    await expect(getRoomByCode('ABC123', navigation)).rejects.toBe(navigation.reason);
    expect(jest.mocked(trackEvent).mock.calls).toEqual([
      ['api_error', { path: '/api/rooms/:code', status: 0, method: 'GET' }],
    ]);
  } finally {
    global.fetch = fetch;
  }
});
