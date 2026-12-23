'use strict';

/**
 * Integration tests for auth routes:
 *   POST   /api/auth/guest   — create a guest session
 *   DELETE /api/auth/guest   — destroy a guest session
 *   GET    /api/auth/me      — return current identity
 *   GET    /api/auth/avatars — return valid avatar IDs
 *
 * No real Supabase connections are made. Registered-user paths mock
 * Supabase; guest paths use the in-memory store directly.
 */

const util = require('util');
const request = require('supertest');

// We need a fresh module state for each describe block so that env vars and
// the in-memory store are predictable.
function loadApp(mockSupabase) {
  jest.resetModules();
  const { _setSupabaseClient } = require('../db/supabase');
  _setSupabaseClient(mockSupabase ?? buildMockSupabase({ data: { user: null }, error: { status: 401 } }));
  const { stopCleanupTimer, _clearStore } = require('../sessions/guestSessionStore');
  _clearStore();
  stopCleanupTimer();
  return require('../index');
}

function buildMockSupabase(userResult) {
  return {
    auth: {
      getUser: jest.fn().mockResolvedValue(userResult),
    },
    from: jest.fn(),
  };
}

afterEach(() => {
  jest.clearAllMocks();
});

// =============================================================================
// POST /api/auth/guest
// =============================================================================

describe('POST /api/auth/guest', () => {
  let app;

  beforeEach(() => {
    app = loadApp();
  });

  // ── Happy path ─────────────────────────────────────────────────────────────

  it('returns 201 with token, session, and validAvatarIds', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Alice' });

    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.token.length).toBeGreaterThanOrEqual(32);

    expect(res.body.session).toMatchObject({
      displayName: 'Alice',
      isGuest: true,
    });
    expect(typeof res.body.session.sessionId).toBe('string');
    expect(typeof res.body.session.expiresAt).toBe('number');

    expect(Array.isArray(res.body.validAvatarIds)).toBe(true);
    expect(res.body.validAvatarIds.length).toBeGreaterThan(0);
    expect(typeof res.body.sessionTtlMs).toBe('number');
  });

  it('answers 400 to malformed JSON without logging the body', async () => {
    const recoveryKey = 'k'.repeat(16) + 'SECRETRECOVERY16';
    const spies = ['error', 'log', 'warn'].map((level) =>
      jest.spyOn(console, level).mockImplementation(() => {})
    );
    try {
      const res = await request(app)
        .post('/api/auth/guest')
        .set('Content-Type', 'application/json')
        .send(`{"displayName":"Alice","recoveryKey":"${recoveryKey}"`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid JSON' });
      for (const spy of spies) {
        for (const args of spy.mock.calls) {
          expect(util.format(...args)).not.toContain(recoveryKey);
        }
      }
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('answers 400 to a name or a key that is not plain text', async () => {
    for (const body of [{ displayName: 'An\u0007a' }, { displayName: 'Ana', recoveryKey: `${'k'.repeat(32)}\u0007k` }]) {
      const res = await request(app).post('/api/auth/guest').send(body);
      expect(res.status).toBe(400);
      expect(res.body.details).toEqual([expect.stringMatching(/plain text/)]);
    }
  });

  it.each([
    ['too large', 413, req => req.send({ displayName: 'x'.repeat(11_000) })],
    ['not the encoding it names', 400, req => req.set('Content-Encoding', 'gzip').send('{"displayName":"Ana"}')],
    ['in an unknown charset', 415, req => req.set('Content-Type', 'application/json; charset=nope').send('{"displayName":"Ana"}')],
  ])('answers a body that is %s with %i and one line in the log', async (_case, status, send) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await send(request(app).post('/api/auth/guest').set('Content-Type', 'application/json'));
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error: 'Invalid request body' });
      expect(log.mock.calls).toEqual([['Rejected request body:', expect.any(String)]]);
    } finally {
      log.mockRestore();
    }
  });

  it('accepts a valid avatarId and reflects it in the session', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Bob', avatarId: 'avatar-5' });

    expect(res.status).toBe(201);
    expect(res.body.session.avatarId).toBe('avatar-5');
  });

  it('defaults to avatar-1 when avatarId is omitted', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Carol' });

    expect(res.status).toBe(201);
    expect(res.body.session.avatarId).toBe('avatar-1');
  });

  it('trims whitespace from the displayName', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: '  Dave  ' });

    expect(res.status).toBe(201);
    expect(res.body.session.displayName).toBe('Dave');
  });

  it('generates distinct tokens on repeated calls', async () => {
    const tokens = new Set();
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post('/api/auth/guest')
        .send({ displayName: `Player${i}` });
      tokens.add(res.body.token);
    }
    expect(tokens.size).toBe(5);
  });

  it('does NOT persist anything to Supabase (from() is never called)', async () => {
    // The mock has from() — if it's called the test will notice.
    const mock = buildMockSupabase({ data: { user: null }, error: null });
    app = loadApp(mock);

    await request(app).post('/api/auth/guest').send({ displayName: 'NoDb' });

    expect(mock.from).not.toHaveBeenCalled();
    expect(mock.auth.getUser).not.toHaveBeenCalled();
  });

  // ── Validation errors ──────────────────────────────────────────────────────

  it('returns 400 when displayName is missing', async () => {
    const res = await request(app).post('/api/auth/guest').send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(res.body.details.some((d) => /displayName/i.test(d))).toBe(true);
  });

  it('returns 400 when displayName is an empty string', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: '' });

    expect(res.status).toBe(400);
  });

  it('returns 400 when displayName is only whitespace', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: '   ' });

    expect(res.status).toBe(400);
  });

  it('returns 400 when displayName exceeds 20 characters', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'A'.repeat(21) });

    expect(res.status).toBe(400);
  });

  it('accepts displayName of exactly 20 characters', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'A'.repeat(20) });

    expect(res.status).toBe(201);
  });

  it('returns 400 for an invalid avatarId', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Eve', avatarId: 'not-a-real-avatar' });

    expect(res.status).toBe(400);
    expect(res.body.details.some((d) => /avatarId/i.test(d))).toBe(true);
  });

  it('returns 400 when displayName is a number (not a string)', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 42 });

    expect(res.status).toBe(400);
  });

  // ── Recovery key ───────────────────────────────────────────────────────────

  it('returns 400 naming recoveryKey when the key is 31 characters', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Rita', recoveryKey: 'r'.repeat(31) });

    expect(res.status).toBe(400);
    expect(res.body.details.some((d) => /recoveryKey/.test(d))).toBe(true);
  });

  it('accepts a 32-character recoveryKey', async () => {
    const res = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Rita', recoveryKey: 'r'.repeat(32) });

    expect(res.status).toBe(201);
  });

  it('returns the same sessionId for two posts with the same recoveryKey', async () => {
    const body = { displayName: 'Rita', recoveryKey: 'r'.repeat(32) };
    const first = await request(app).post('/api/auth/guest').send(body);
    const second = await request(app).post('/api/auth/guest').send(body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.session.sessionId).toBe(first.body.session.sessionId);
  });
});

// =============================================================================
// POST /api/auth/guest: age answer and name rules
// =============================================================================

describe('POST /api/auth/guest: age answer and name rules', () => {
  const RECOVERY_KEY = 'k'.repeat(32);
  const ADULT = { ageGroup: 'adult', rulesVersion: 1 };
  const TEEN = { ageGroup: '13_to_17', rulesVersion: 1 };
  const CHILD = { ageGroup: 'under_13', rulesVersion: 1 };
  const NOTHING_SAVED = {
    ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
  };
  let app;
  let db;
  let policy;
  let guests;
  let removedNames;

  const register = (body) => request(app).post('/api/auth/guest').send({ displayName: 'Alice', ...body });

  beforeEach(() => {
    removedNames = [];
    db = buildMockSupabase({ data: { user: null }, error: { status: 401 } });
    db.rpc = jest.fn((_name, { p_player_ids: ids }) => ({
      abortSignal: async () => ({ data: Object.fromEntries(ids.map((id) => [id, { ...NOTHING_SAVED, removedNames }])), error: null }),
    }));
    app = loadApp(db);
    policy = require('../safety/policy');
    policy._setTestDefault(null);
    guests = require('../sessions/guestSessionStore');
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('keeps the answer with the session and does not send it back', async () => {
    const before = Date.now();
    const res = await register(ADULT);
    expect(res.status).toBe(201);
    expect(res.body.session).not.toHaveProperty('answer');
    const { answer } = guests.getGuestSession(res.body.token);
    expect(answer).toEqual({ ...ADULT, answeredAt: expect.any(Number) });
    expect(answer.answeredAt).toBeGreaterThanOrEqual(before);
  });

  it('still creates a session without an answer, because a running game may need it', async () => {
    const res = await register({});
    expect(res.status).toBe(201);
    expect(guests.getGuestSession(res.body.token).answer).toBeNull();
  });

  it('refuses a child and creates no session', async () => {
    const before = guests.getActiveSessionCount();
    const res = await register(CHILD);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: expect.any(String), code: 'under_13' });
    expect(guests.getActiveSessionCount()).toBe(before);
  });

  it('gives a teenager only names from the lists', async () => {
    const typed = await register(TEEN);
    expect(typed.status).toBe(400);
    expect(typed.body.code).toBe('name_not_allowed');
    expect(guests.getActiveSessionCount()).toBe(0);
    expect((await register({ ...TEEN, displayName: 'Quiet Otter 42' })).status).toBe(201);
  });

  it.each([ADULT, {}])('refuses a bad name with %j, without the word or the reason', async (answer) => {
    const res = await register({ ...answer, displayName: 'You asshole' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.any(String), code: 'text_refused' });
    expect(JSON.stringify(res.body)).not.toMatch(/asshole|harassment|hate|threats|sexual|contact/i);
  });

  it('refuses a removed name, typed or picked, and keeps the same guest for the next one', async () => {
    const { textKey } = require('../safety/textRules');
    removedNames = [textKey('Alice'), textKey('Quiet Otter 42')];
    const before = guests.createGuestSession('Alice', undefined, RECOVERY_KEY).session.sessionId;
    for (const body of [{ ...ADULT, displayName: 'A l i c e' }, { ...TEEN, displayName: 'Quiet Otter 42' }]) {
      const res = await register({ ...body, recoveryKey: RECOVERY_KEY });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('text_refused');
    }
    const res = await register({ ...ADULT, displayName: 'Bea', recoveryKey: RECOVERY_KEY });
    expect(res.body.session).toMatchObject({ sessionId: before, displayName: 'Bea' });
  });

  it('goes on when the removed names cannot be read', async () => {
    db.rpc.mockReturnValue({ abortSignal: async () => ({ data: null, error: { message: 'down' } }) });
    expect((await register({ ...ADULT, recoveryKey: RECOVERY_KEY })).status).toBe(201);
    expect((await register({ ...CHILD, recoveryKey: RECOVERY_KEY })).status).toBe(403);
  });

  it.each([
    { ageGroup: 'adult' }, { rulesVersion: 1 }, { ageGroup: 17, rulesVersion: 1 }, { ageGroup: 'adult', rulesVersion: '1' },
  ])('answers 400 to half an answer or a wrong one: %j', async (body) => {
    const res = await register(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
  });

  it('gives a renamed guest the same ID', async () => {
    const first = await register({ ...ADULT, recoveryKey: RECOVERY_KEY });
    const second = await register({ ...ADULT, displayName: 'Bea', recoveryKey: RECOVERY_KEY });
    expect(second.body.session.displayName).toBe('Bea');
    expect(second.body.session.sessionId).toBe(first.body.session.sessionId);
  });

  it.each([
    ['a teenager', { ...TEEN, displayName: 'Quiet Otter 42' }, 201, null],
    ['a teenager whose name is refused', TEEN, 400, null],
    ['a child', CHILD, 403, 'under_13'],
  ])('a newer answer from %s replaces the old one on every token and in a running game', async (_case, body, status, refusal) => {
    const { token, session: { sessionId } } = (await register({ ...ADULT, recoveryKey: RECOVERY_KEY })).body;
    expect(policy.isAdult(policy.getPolicy(sessionId))).toBe(true);

    expect((await register({ ...body, recoveryKey: RECOVERY_KEY })).status).toBe(status);
    expect(policy.getPolicy(sessionId).ageGroup).toBe(body.ageGroup);
    expect(policy.seatRefusal(policy.getPolicy(sessionId))).toBe(refusal);

    // As a later join with the first token would, once memory is empty.
    policy.dropIdlePolicies(new Set());
    await policy.loadPolicies(db, [{ playerId: sessionId, answer: guests.getGuestSession(token).answer }]);
    expect(policy.getPolicy(sessionId).ageGroup).toBe(body.ageGroup);
  });

  it('does not lose an answer to a page that sends none', async () => {
    const { token } = (await register({ ...ADULT, recoveryKey: RECOVERY_KEY })).body;
    const { sessionId } = (await register({ recoveryKey: RECOVERY_KEY })).body.session;
    expect(guests.getGuestSession(token).answer).toMatchObject(ADULT);
    expect(policy.isAdult(policy.getPolicy(sessionId))).toBe(true);
  });

  it('never answers for another player named in the body', async () => {
    const other = (await register({ ...ADULT, recoveryKey: RECOVERY_KEY })).body;
    const { sessionId } = other.session;
    const res = await register({ ...CHILD, displayName: 'Mallory', sessionId, id: sessionId, playerId: sessionId, userId: sessionId });
    expect(res.status).toBe(403);
    await register({ ...ADULT, displayName: 'Mallory', sessionId, id: sessionId, playerId: sessionId, userId: sessionId });
    expect(guests.getGuestSession(other.token)).toMatchObject({ displayName: 'Alice', answer: ADULT });
    expect(policy.getPolicy(sessionId).ageGroup).toBe('adult');
  });
});

// =============================================================================
// DELETE /api/auth/guest
// =============================================================================

describe('DELETE /api/auth/guest', () => {
  let app;

  beforeEach(() => {
    app = loadApp();
  });

  it('returns 200 and invalidates the guest session', async () => {
    // Create a session via the API
    const createRes = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Frank' });
    const { token } = createRes.body;

    // Delete it
    const deleteRes = await request(app)
      .delete('/api/auth/guest')
      .set('Authorization', `Bearer ${token}`);

    expect(deleteRes.status).toBe(200);

    // Confirm the session is gone — GET /me should now 401
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    expect(meRes.status).toBe(401);
  });

  it('returns 401 when no token is provided', async () => {
    const res = await request(app).delete('/api/auth/guest');
    expect(res.status).toBe(401);
  });

  it('returns 200 even when called by a registered user (no-op for non-guests)', async () => {
    // Registered user: Supabase returns a valid user.
    const mock = buildMockSupabase({
      data: {
        user: { id: 'reg-user', email: 'r@r.com', user_metadata: {} },
      },
      error: null,
    });
    app = loadApp(mock);

    const res = await request(app)
      .delete('/api/auth/guest')
      .set('Authorization', 'Bearer registered-jwt');

    expect(res.status).toBe(200);
  });
});

// =============================================================================
// GET /api/auth/me
// =============================================================================

describe('GET /api/auth/me', () => {
  let app;

  beforeEach(() => {
    app = loadApp();
  });

  it('uses a neutral nickname when a Google account has no saved profile', async () => {
    app = loadApp(buildMockSupabase({
      data: { user: { id: 'google-player', email: 'player@example.com', user_metadata: { full_name: 'Card Player' } } },
      error: null,
    }));

    const res = await request(app).get('/api/auth/me').set('Authorization', 'Bearer account-token');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'google-player', isGuest: false, displayName: 'Player' });
    expect(res.body.sessionId).toBeUndefined();
  });

  it('returns guest identity for a guest token', async () => {
    const createRes = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'Grace', avatarId: 'avatar-7' });
    const { token } = createRes.body;

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.isGuest).toBe(true);
    expect(res.body.displayName).toBe('Grace');
    expect(res.body.avatarId).toBe('avatar-7');
    expect(typeof res.body.sessionId).toBe('string');
    // Must NOT expose internal _noDbWrites flag to the client
    expect(res.body._noDbWrites).toBeUndefined();
  });

  it('returns 401 when no token is provided', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });

  it('returns 401 for an expired / unknown token', async () => {
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Bearer expired-unknown-token');
    expect(res.status).toBe(401);
  });
});

// =============================================================================
// GET /api/auth/avatars
// =============================================================================

describe('GET /api/auth/avatars', () => {
  let app;

  beforeEach(() => {
    app = loadApp();
  });

  it('returns 200 with a non-empty list of avatar IDs', async () => {
    const res = await request(app).get('/api/auth/avatars');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.avatarIds)).toBe(true);
    expect(res.body.avatarIds.length).toBeGreaterThan(0);
  });

  it('is a public endpoint — works without any auth token', async () => {
    const res = await request(app).get('/api/auth/avatars');
    expect(res.status).toBe(200);
  });

  it('avatar IDs match the format avatar-N', async () => {
    const res = await request(app).get('/api/auth/avatars');
    for (const id of res.body.avatarIds) {
      expect(id).toMatch(/^avatar-\d+$/);
    }
  });
});

// =============================================================================
// GET /api/auth/me — profile enrichment from user_profiles
// =============================================================================
//
// The /me endpoint fetches the authoritative display_name and avatar_id from
// the user_profiles table. This is important for Google OAuth users whose
// display name is stored in user_profiles (set by the OAuth callback route),
// not in user_metadata.

describe('GET /api/auth/me: profile enrichment', () => {
  /**
   * Build a Supabase mock that supports the chained profile query used in /me:
   *   supabase.from('user_profiles').select(...).eq(...).maybeSingle()
   */
  function buildProfileMock(userResult, profileResult) {
    const maybeSingleMock = jest.fn().mockResolvedValue(profileResult);
    const eqMock = jest.fn().mockReturnValue({ maybeSingle: maybeSingleMock });
    const selectMock = jest.fn().mockReturnValue({ eq: eqMock });
    const fromMock = jest.fn().mockReturnValue({ select: selectMock });

    return {
      auth: { getUser: jest.fn().mockResolvedValue(userResult) },
      from: fromMock,
      _mocks: { maybeSingleMock, eqMock, selectMock, fromMock },
    };
  }

  it('ignores the metadata name when the profile is missing', async () => {
    const mock = buildProfileMock(
      {
        data: {
          user: {
            id: 'no-profile-user',
            email: 'noprofile@example.com',
            user_metadata: { display_name: 'MetaUser', avatar_id: 'avatar-5' },
          },
        },
        error: null,
      },
      // No profile row
      { data: null, error: null }
    );
    const app = loadApp(mock);

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Bearer jwt');

    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Player');
    expect(res.body.avatarId).toBe('avatar-5');
  });

  it('falls back gracefully when profile lookup throws', async () => {
    const throwingMock = {
      auth: {
        getUser: jest.fn().mockResolvedValue({
          data: {
            user: {
              id: 'throw-user',
              email: 'throw@example.com',
              user_metadata: { display_name: 'ThrowUser' },
            },
          },
          error: null,
        }),
      },
      from: jest.fn().mockImplementation(() => {
        throw new Error('DB unavailable');
      }),
    };
    const app = loadApp(throwingMock);

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Bearer jwt');

    // Must still return 200 — profile lookup failure is non-fatal
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Player');
  });

  it('profile lookup is NOT performed for guest sessions (guest /me is DB-free)', async () => {
    // Guest tokens are resolved in-memory — from() must never be called.
    const trackingMock = {
      auth: { getUser: jest.fn() },
      from: jest.fn(),
    };
    const app = loadApp(trackingMock);

    const createRes = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'GuestMe' });
    const { token } = createRes.body;

    await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    // from() must NOT have been called for a guest /me request
    expect(trackingMock.from).not.toHaveBeenCalled();
  });
});

// =============================================================================
// No-DB-write guarantee
// =============================================================================

describe('Guest session: no database writes', () => {
  it('entire guest session lifecycle makes zero Supabase writes', async () => {
    // A mock with explicit tracking — any DB write would be caught.
    const mock = {
      auth: { getUser: jest.fn() },
      from: jest.fn().mockReturnThis(),
      insert: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
      upsert: jest.fn().mockReturnThis(),
      delete: jest.fn().mockReturnThis(),
    };
    const app = loadApp(mock);

    // Create session
    const createRes = await request(app)
      .post('/api/auth/guest')
      .send({ displayName: 'NoDbTest' });
    const { token } = createRes.body;

    // Read identity
    await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    // Destroy session
    await request(app)
      .delete('/api/auth/guest')
      .set('Authorization', `Bearer ${token}`);

    // Zero database interaction throughout
    expect(mock.from).not.toHaveBeenCalled();
    expect(mock.insert).not.toHaveBeenCalled();
    expect(mock.update).not.toHaveBeenCalled();
    expect(mock.upsert).not.toHaveBeenCalled();
    expect(mock.delete).not.toHaveBeenCalled();
    expect(mock.auth.getUser).not.toHaveBeenCalled();
  });
});
