'use strict';

const request = require('supertest');
const { RULES_VERSION } = require('../safety/rules');
const { textKey } = require('../safety/textRules');

const ANA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';
const ANSWERED_AT = '2026-12-20T10:00:00+00:00';
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};

let app;
let db;
let guests;
let saved;
let names;
let failing;
let stuck;

/** What a request gets from a database that never answers: nothing, until its own time limit ends it. */
function _untilAborted(signal) {
  return new Promise((resolve) => {
    signal?.addEventListener('abort', () => resolve({ data: null, error: signal.reason }), { once: true });
  });
}

function _reply(name, params) {
  if (failing === name) return { data: null, error: { message: 'down' } };
  if (name === 'player_safety') {
    return { data: Object.fromEntries(params.p_player_ids.map((id) => [id, { ...NOTHING_SAVED, ...saved[id] }])), error: null };
  }
  if (!saved[params.p_user_id]) return { data: null, error: { code: 'P0002', message: 'query returned no rows' } };
  // Like the real function: an answer that is already saved stays.
  saved[params.p_user_id].ageGroup ??= params.p_age_group;
  Object.assign(saved[params.p_user_id], { rulesVersion: params.p_rules_version, answeredAt: ANSWERED_AT });
  return { data: {}, error: null };
}

/** The one profile a query names, or none. */
function _profiles() {
  let change;
  let id;
  let limit;
  async function _run() {
    if (stuck === 'user_profiles') return _untilAborted(limit);
    if (failing === 'user_profiles') return { data: null, error: { message: 'down' } };
    if (!(id in names)) return { data: [], error: null };
    if (change) names[id] = change.display_name;
    return { data: [{ id, display_name: names[id] }], error: null };
  }
  const query = {
    select: () => query,
    abortSignal: (signal) => { limit = signal; return query; },
    update: (values) => { change = values; return query; },
    eq: (_column, value) => { id = value; return query; },
    then: (resolve, reject) => _run().then(resolve, reject),
  };
  return query;
}

function _send(method, path, token, body) {
  const call = request(app)[method](`/api/safety${path}`);
  if (token) call.set('Authorization', `Bearer ${token}`);
  return body ? call.send(body) : call;
}

beforeEach(() => {
  jest.resetModules();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  failing = null;
  stuck = null;
  saved = { [ANA]: { ageGroup: 'adult', rulesVersion: RULES_VERSION, answeredAt: ANSWERED_AT }, [BEN]: {} };
  names = { [ANA]: 'Ana', [BEN]: 'Ben' };
  db = {
    auth: { getUser: jest.fn(async (token) => {
      const id = { ana: ANA, ben: BEN }[token];
      return id ? { data: { user: { id, user_metadata: {} } }, error: null } : { data: {}, error: { status: 401 } };
    }) },
    rpc: jest.fn((name, params) => {
      if (stuck === name) return Object.assign(_untilAborted(), { abortSignal: _untilAborted });
      const reply = Promise.resolve(_reply(name, params));
      return Object.assign(reply, { abortSignal: () => reply });
    }),
    from: jest.fn(_profiles),
  };
  require('../db/supabase')._setSupabaseClient(db);
  require('../safety/policy')._setTestDefault(null);
  guests = require('../sessions/guestSessionStore');
  guests._clearStore();
  app = require('../index');
});

afterEach(() => {
  guests.stopCleanupTimer();
  jest.restoreAllMocks();
});

describe('GET /api/safety/names', () => {
  it('offers six names to someone who has no token yet', async () => {
    const { isGeneratedName } = require('../safety/names');
    const res = await _send('get', '/names?count=5000');
    expect(res.status).toBe(200);
    expect(new Set(res.body.names).size).toBe(6);
    expect(res.body.names.every(isGeneratedName)).toBe(true);
    expect(db.auth.getUser).not.toHaveBeenCalled();
  });
});

describe('GET /api/safety/me', () => {
  it('needs a token', async () => {
    expect((await _send('get', '/me')).status).toBe(401);
  });

  it('tells an account what is saved, with times in milliseconds', async () => {
    const until = '2027-01-01T00:00:00+00:00';
    saved[ANA].restrictions = [{ id: 'r1', kind: 'voice', expiresAt: until }, { id: 'r2', kind: 'lines', expiresAt: null }];
    const res = await _send('get', '/me', 'ana');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      ageGroup: 'adult', rulesVersion: RULES_VERSION, needs: null,
      restrictions: [{ kind: 'voice', expiresAt: Date.parse(until) }, { kind: 'lines', expiresAt: null }],
    });
  });

  it.each([
    ['refused', { ageGroup: 'under_13' }, 'Ana'],
    ['rules', {}, 'Ana'],
    ['rules', { ageGroup: 'adult', rulesVersion: RULES_VERSION - 1 }, 'Ana'],
    ['name', { ageGroup: '13_to_17', rulesVersion: RULES_VERSION }, 'Ana'],
    [null, { ageGroup: '13_to_17', rulesVersion: RULES_VERSION }, 'Quiet Otter 42'],
    [null, { ageGroup: 'adult', rulesVersion: RULES_VERSION }, 'Ana'],
  ])('needs %s for %j named %s, also while suspended', async (needs, answer, name) => {
    saved[ANA] = { answeredAt: new Date().toISOString(), ...answer, restrictions: [{ id: 'r1', kind: 'suspended', expiresAt: null }] };
    names[ANA] = name;
    const res = await _send('get', '/me', 'ana');
    expect(res.body).toMatchObject({ needs, restrictions: [{ kind: 'suspended', expiresAt: null }] });
  });

  it('knows a guest’s answer from their session', async () => {
    const answer = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION, answeredAt: Date.now() };
    const { token } = guests.createGuestSession('Quiet Otter 42', undefined, 'k'.repeat(32), answer);
    expect((await _send('get', '/me', token)).body)
      .toEqual({ ageGroup: '13_to_17', rulesVersion: RULES_VERSION, needs: null, restrictions: [] });
    const unanswered = guests.createGuestSession('Bob').token;
    expect((await _send('get', '/me', unanswered)).body).toMatchObject({ ageGroup: null, needs: 'rules' });
    expect(db.from).not.toHaveBeenCalled();
  });

  it.each(['player_safety', 'user_profiles'])('answers 503 when %s cannot be read', async (broken) => {
    saved[ANA] = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION, answeredAt: new Date().toISOString() };
    failing = broken;
    const res = await _send('get', '/me', 'ana');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: expect.any(String), code: 'safety_unavailable' });
  });
});

describe('POST /api/safety/agree', () => {
  const adult = { ageGroup: 'adult', rulesVersion: RULES_VERSION };

  it('is for accounts only', async () => {
    const { token } = guests.createGuestSession('Guest');
    expect((await _send('post', '/agree', undefined, adult)).status).toBe(401);
    expect((await _send('post', '/agree', token, adult)).status).toBe(403);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('saves the answer and returns the new state', async () => {
    const res = await _send('post', '/agree', 'ben', adult);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...adult, needs: null, restrictions: [] });
    expect(db.rpc).toHaveBeenCalledWith('save_safety_answer', { p_user_id: BEN, p_age_group: 'adult', p_rules_version: RULES_VERSION });
  });

  it('returns the answer that stands, not the one that was sent', async () => {
    saved[BEN] = { ageGroup: 'under_13', rulesVersion: RULES_VERSION, answeredAt: ANSWERED_AT };
    expect((await _send('post', '/agree', 'ben', adult)).body).toMatchObject({ ageGroup: 'under_13', needs: 'refused' });
  });

  it('never saves rules that do not exist yet', async () => {
    await _send('post', '/agree', 'ben', { ageGroup: 'adult', rulesVersion: 999 });
    expect(saved[BEN].rulesVersion).toBe(RULES_VERSION);
  });

  it.each([
    {}, { ageGroup: 'adult' }, { rulesVersion: 1 }, { ageGroup: 17, rulesVersion: 1 }, { ageGroup: ['adult'], rulesVersion: 1 },
    { ageGroup: 'adult', rulesVersion: 0 }, { ageGroup: 'adult', rulesVersion: '1' }, { ageGroup: 'adult', rulesVersion: 1.5 },
  ])('refuses %j', async (body) => {
    const res = await _send('post', '/agree', 'ben', body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('answers for the player in the token, whatever ID the body names', async () => {
    await _send('post', '/agree', 'ben', { ageGroup: '13_to_17', rulesVersion: 1, id: ANA, userId: ANA, playerId: ANA, sessionId: ANA, p_user_id: ANA });
    expect(saved[BEN].ageGroup).toBe('13_to_17');
    expect(saved[ANA].ageGroup).toBe('adult');
  });

  it('answers 404 for an account without a profile and 503 when saving fails', async () => {
    delete saved[BEN];
    expect((await _send('post', '/agree', 'ben', adult)).status).toBe(404);
    failing = 'save_safety_answer';
    const res = await _send('post', '/agree', 'ben', adult);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('safety_unavailable');
  });
});

describe('POST /api/safety/name', () => {
  const name = (displayName, token = 'ana', more = {}) => _send('post', '/name', token, { displayName, ...more });

  it('is for accounts only', async () => {
    const { token } = guests.createGuestSession('Guest');
    expect((await name('Aiko', token)).status).toBe(403);
    expect(db.from).not.toHaveBeenCalled();
  });

  it('saves a trimmed name for the player in the token, whatever ID the body names', async () => {
    const res = await name('  Aiko ', 'ana', { id: BEN, userId: BEN, playerId: BEN });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ displayName: 'Aiko' });
    expect(names).toEqual({ [ANA]: 'Aiko', [BEN]: 'Ben' });
  });

  it.each([undefined, null, 42, ['Quiet Otter 42'], '', '   ', 'A'.repeat(21), 'An\u0007a'])('refuses %j as no name at all', async (displayName) => {
    const res = await name(displayName);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(names[ANA]).toBe('Ana');
  });

  it('refuses a bad or a removed name without saying why', async () => {
    saved[ANA].removedNames = [textKey('Aiko')];
    const [bad, removed] = [await name('You asshole'), await name('A i k o')];
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: expect.any(String), code: 'text_refused' });
    expect(JSON.stringify(bad.body)).not.toMatch(/asshole|harassment|hate|threats|sexual|contact/i);
    expect(removed.body).toEqual(bad.body);
    expect(names[ANA]).toBe('Ana');
  });

  it('lets a teenager save only a name from the lists', async () => {
    saved[ANA] = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION, answeredAt: new Date().toISOString() };
    const typed = await name('Aiko');
    expect(typed.status).toBe(400);
    expect(typed.body.code).toBe('name_not_allowed');
    expect((await name('Quiet Otter 42')).status).toBe(200);
    expect(names[ANA]).toBe('Quiet Otter 42');
  });

  it('saves nothing for a child, or when the check or the save fails', async () => {
    failing = 'player_safety';
    expect((await name('Aiko')).status).toBe(503);
    failing = 'user_profiles';
    expect((await name('Aiko')).status).toBe(503);
    failing = null;
    saved[ANA] = { ageGroup: 'under_13', rulesVersion: RULES_VERSION, answeredAt: ANSWERED_AT };
    const res = await name('Quiet Otter 42');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('under_13');
    expect(names[ANA]).toBe('Ana');
  });
});

describe('a database that never answers', () => {
  const teen = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION };

  it.each([
    ['save_safety_answer', 'post', '/agree', teen],
    ['user_profiles', 'get', '/me', undefined],
    ['user_profiles', 'post', '/name', { displayName: 'Quiet Otter 42' }],
  ])('stops waiting for %s after three seconds: %s %s', async (part, method, path, body) => {
    saved[ANA] = { ...teen, answeredAt: new Date().toISOString() };
    stuck = part;
    const { timeout } = AbortSignal;
    const limits = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout.call(AbortSignal, 20));
    const res = await _send(method, path, 'ana', body);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('safety_unavailable');
    expect(limits.mock.calls.every(([limit]) => limit === 3000)).toBe(true);
  });
});

it('sends a restriction without an end as null', async () => {
  saved[ANA].restrictions = [{ id: 'r1', kind: 'voice', expiresAt: 'infinity' }];
  expect((await _send('get', '/me', 'ana')).body.restrictions).toEqual([{ kind: 'voice', expiresAt: null }]);
});
