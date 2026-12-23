'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const request = require('supertest');
const WebSocket = require('ws');
const app = require('../index');
const { _setSupabaseClient } = require('../db/supabase');
const { fillWithBots } = require('../game/botFiller');
const { createGameState } = require('../game/gameState');
const { _clearAll, getGame, registerConnection, setGame } = require('../game/gameStore');
const { _clearRoomCache } = require('../lib/daily');
const live = require('../safety/live');
const policy = require('../safety/policy');
const { RULES_VERSION } = require('../safety/rules');
const { _clearEjects, stopVoice } = require('../safety/voiceLimits');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');

const CODE = 'VOICE1';
const LOBBY = 'LOBBY1';
const API = 'https://api.daily.co/v1';
const WEBHOOK_KEY = Buffer.from('test webhook signing key');
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION, answeredAt: '2026-12-01T00:00:00Z' };
const EVERYONE = { base: true, byUserId: {} };

const _account = (digit, displayName) => ({
  id: `${digit}${'0'.repeat(7)}-0000-4000-8000-000000000000`, token: `token-${digit}`, displayName, session: randomUUID(),
});
const ana = _account(1, 'Anastasia Typed');
const bea = _account(2, 'Beatrix Typed');
const cat = _account(3, 'Catalina Typed');
const accounts = [ana, bea, cat];

const server = http.createServer(app);
const originalEnv = process.env;
const originalFetch = global.fetch;
let daily, db, gates, sockets;

const _without = (...others) => ({ base: true, byUserId: Object.fromEntries(others.map(({ id }) => [id, false])) });
/** The update that keeps Ana and Bea apart. */
const PAIR = { [ana.session]: _without(bea), [bea.session]: _without(ana) };

/** Waits for the promise that `held` has for this request, once. */
async function _heldBack(held, name) {
  const wait = held.get(name);
  held.delete(name);
  await wait;
}

function _database() {
  const saved = {
    rooms: [], player_blocks: [], room_players: [], room_voice_sessions: [], user_profiles: [],
    safety: Object.fromEntries(accounts.map(({ id }) => [id, ADULT])), restrictions: {}, calls: [],
    // Requests in `failing` answer with an error, and so does a load of a player in `unknown`. The next one in `lost`
    // runs, but its answer is an error. The next one in `held` waits for its promise.
    failing: new Set(), unknown: new Set(), lost: new Set(), held: new Map(),
  };
  const functions = {
    player_safety: ({ p_player_ids: ids }) => Object.fromEntries(ids.map(id => [id, {
      ...NOTHING_SAVED, ...saved.safety[id],
      restrictions: (saved.restrictions[id] ?? []).map(kind => ({ id: `${id}-${kind}`, kind, expiresAt: null })),
      blocked: saved.player_blocks.filter(row => row.blocker_id === id).map(row => row.blocked_id),
    }])),
    // The account gets the guest's blocks once, and whoever blocked the guest also blocks the account.
    merge_guest_safety({ p_guest_id: guest, p_account_id: account }) {
      for (const row of saved.player_blocks.filter(({ blocker_id: id, merged }) => id === guest && !merged)) {
        row.merged = true;
        saved.player_blocks.push({ ...row, blocker_id: account, merged: false });
      }
      for (const row of saved.player_blocks.filter(({ blocked_id: id }) => id === guest)) saved.player_blocks.push({ ...row, blocked_id: account });
    },
    reserve_metered_voice_window: () => ({ expires_at: Math.floor(Date.now() / 1000) + 20, claim_id: null, call_seconds: 600 }),
  };
  async function _answer(name, run, isDown = saved.failing.has(name)) {
    saved.calls.push(name);
    await _heldBack(saved.held, name);
    if (isDown) return { data: null, error: new Error(`${name} is down`) };
    const data = JSON.parse(JSON.stringify(run() ?? null));
    return saved.lost.delete(name) ? { data: null, error: new Error(`the answer of ${name} is lost`) } : { data, error: null };
  }
  saved.rpc = (name, args) => {
    const isUnknown = args?.p_player_ids?.some(id => saved.unknown.has(id));
    const reply = _answer(name, () => functions[name]?.(args), isUnknown || undefined);
    return Object.assign(reply, { abortSignal: () => reply });
  };
  saved.from = (table) => {
    const filters = [];
    let write = rows => rows;
    const run = () => _answer(table, () => write((saved[table] ?? []).filter(row => filters.every(matches => matches(row)))));
    const query = {
      eq: (column, value) => { filters.push(row => (row[column] ?? null) === (value ?? null)); return query; },
      in: (column, values) => { filters.push(row => values.includes(row[column])); return query; },
      update: (values) => { write = rows => rows.map(row => Object.assign(row, values)); return query; },
      delete: () => { write = (rows) => { saved[table] = saved[table].filter(row => !rows.includes(row)); return rows; }; return query; },
      upsert: (row, { onConflict, ignoreDuplicates }) => {
        write = () => {
          const known = saved[table].find(other => onConflict.split(',').every(column => other[column] === row[column]));
          if (!known) saved[table].push({ ...row });
          else if (!ignoreDuplicates) Object.assign(known, row);
        };
        return query;
      },
      maybeSingle: async () => {
        const { data, error } = await run();
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve, reject) => run().then(resolve, reject),
    };
    for (const method of ['select', 'gte', 'order', 'limit', 'or', 'not', 'is', 'abortSignal']) query[method] = () => query;
    return query;
  };
  saved.auth = { getUser: async (token) => {
    const account = accounts.find(other => other.token === token);
    return account ? { data: { user: { id: account.id, user_metadata: {} } }, error: null } : { data: { user: null }, error: { status: 401 } };
  } };
  return saved;
}

/**
 * Daily as the real call showed it: a room never says `sfu_switchover`. `held` is as in the database, by the end of the
 * path, or by the session of an update. Every answer takes `latency`. An update of a session in `gone` is refused with
 * `refusal`, and so is every token once that is set. `broken` has the ends of paths that answer with an error.
 */
function _daily() {
  const fake = { requests: [], present: [], isFailing: false, isRoomGone: false, held: new Map(), latency: 0, gone: new Set(), refusal: null, broken: new Set() };
  global.fetch = jest.fn(async (url, { method = 'GET', body } = {}) => {
    const path = String(url).replace(API, '');
    fake.requests.push({ method, path, ...(body && { body: JSON.parse(body) }) });
    if (fake.isFailing) throw new DOMException('Timed out', 'TimeoutError');
    if (fake.isRoomGone) return Response.json({ error: 'not-found' }, { status: 404 });
    const [, , name, action] = path.split('/');
    if (fake.broken.has(action)) return Response.json({ error: 'server-error' }, { status: 500 });
    await _heldBack(fake.held, action);
    if (fake.latency) await new Promise(resolve => setTimeout(resolve, fake.latency));
    const named = action === 'update-permissions' ? Object.keys(JSON.parse(body).data) : [];
    for (const session of named) await _heldBack(fake.held, session);
    const isRefused = named.some(session => fake.gone.has(session));
    if (fake.refusal && (isRefused || path === '/meeting-tokens')) {
      return Response.json({ error: 'refused', info: body }, { status: fake.refusal });
    }
    if (action === 'update-permissions') return Response.json({ status: 'sent' });
    if (path === '/meeting-tokens') return Response.json({ token: 'daily-token' });
    if (action === 'presence') return Response.json({ total_count: fake.present.length, data: fake.present });
    if (action === 'eject') return Response.json({ ejectedIds: [] });
    return Response.json({
      name, url: `https://literati.daily.co/${name}`, privacy: 'private',
      config: { enforce_unique_user_ids: true, enable_adaptive_simulcast: true },
    });
  });
  return fake;
}

const _requests = part => daily.requests.filter(({ path }) => path.endsWith(part));
/** What each session was told, in order. An update names one session, so that one that left cannot spoil another's. */
function _told() {
  return _inTurn(..._requests('/update-permissions').map(({ body }) => {
    const [[session, { canReceive }], ...others] = Object.entries(body.data);
    expect(others).toEqual([]);
    return { [session]: canReceive };
  }));
}
/** What _told returns after these, each of which is whom the sessions in it may hear. */
function _inTurn(...updates) {
  const told = {};
  for (const [session, limits] of updates.flatMap(Object.entries)) (told[session] ??= []).push(limits);
  return told;
}

function _enter(...people) {
  daily.present.push(...people.map(({ id, session }) => ({ id: session, userId: id, userName: 'Player' })));
}

function _gate() {
  let release, fail;
  const promise = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  gates.push(release);
  return { promise, release, fail };
}

async function _until(probe) {
  for (let i = 0; i < 5000; i++) {
    const found = probe();
    if (found) return found;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Timed out');
}

/** Long enough for anything that already began here, because nothing in these tests leaves the process. */
async function _settled() {
  for (let i = 0; i < 100; i++) await new Promise(resolve => setImmediate(resolve));
}

/** Waits for this many updates, and for whatever else began. */
async function _updated(count) {
  await _until(() => _requests('/update-permissions').length >= count);
  await _settled();
}

/** In small steps, because one pause can begin only after the last one ended. */
async function _pass(ms) {
  for (let left = ms; left > 0; left -= 500) {
    jest.advanceTimersByTime(Math.min(left, 500));
    await _settled();
  }
}

function _start({ people = accounts, others = [], code = CODE } = {}) {
  const seats = [...people.map(person => ({ ...person, isGuest: false })), ...others].map(({ id, displayName, isGuest }, seatIndex) => ({
    seatIndex, playerId: id, displayName, avatarId: 'avatar-3', teamId: 1 + seatIndex % 2, isBot: false, isGuest,
  }));
  const gs = createGameState({
    roomCode: code, roomId: randomUUID(), variant: 'remove_7s', playerCount: 6, voiceEnabled: true,
    seats: [...seats, ...fillWithBots(6, new Map(seats.map(seat => [seat.seatIndex, seat])))],
  });
  setGame(code, gs);
  return gs;
}

const _load = (...people) => policy.loadPolicies(db, people.map(({ id }) => ({ playerId: id })));
const _forgetPolicies = () => policy.dropIdlePolicies(new Set());

function _saveBlock(blocker, blocked) {
  db.player_blocks.push({ blocker_id: blocker.id, blocked_id: blocked.id, blocker_is_guest: false, known_name: 'Someone' });
}

function _post(path, player, body = {}) {
  return request(server).post(path).set('Authorization', `Bearer ${player.token}`).send(body);
}

const _join = player => _post(`/api/rooms/${CODE}/voice/join`, player);
const _block = (player, { id }) => _post('/api/safety/block', player, { playerId: id });
const _unblock = (player, { id }) => _post('/api/safety/unblock', player, { playerId: id });

/** What this player's meeting token says. */
async function _tokenOf(player) {
  await _join(player).expect(200);
  return _requests('/meeting-tokens').at(-1).body.properties;
}

function _event(type, { id, session }, { room = getGame(CODE).voiceRoomKey, joinedAt = 1798000000.5, ...payload } = {}, key = WEBHOOK_KEY) {
  const body = { type, payload: { room, user_id: id, user_name: 'Player', session_id: session, joined_at: joinedAt, ...payload } };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', key).update(`${timestamp}.${JSON.stringify(body)}`).digest('base64');
  return request(server).post('/api/voice/events').set('X-Webhook-Timestamp', timestamp).set('X-Webhook-Signature', signature).send(body);
}

const _joined = (player, payload, key) => _event('participant.joined', player, payload, key);

function _expectNoPlayerInLogs() {
  const logged = JSON.stringify([...console.warn.mock.calls, ...console.error.mock.calls]);
  for (const { id, displayName, session } of accounts) {
    for (const secret of [id, displayName, session]) expect(logged).not.toContain(secret);
  }
}

beforeAll(async () => {
  policy._setTestDefault(null);
  lobby.attachRoomSocketServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

beforeEach(() => {
  // A pause that a test leaves behind must not end in a later one.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'Date', 'performance'] });
  for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
  process.env = {
    ...originalEnv, DAILY_API_KEY: 'test-key', DAILY_DOMAIN: 'literati.daily.co', DAILY_WEBHOOK_HMAC: WEBHOOK_KEY.toString('base64'),
  };
  gates = [];
  sockets = [];
  db = _database();
  _setSupabaseClient(db);
  daily = _daily();
});

afterEach(async () => {
  for (const release of gates) release();
  await _settled();
  const closed = sockets.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => once(ws, 'close'));
  for (const ws of sockets) ws.terminate();
  await Promise.all(closed);
  await _until(() => !lobby.roomClients.size);
  lobby._resetRoomState();
  _clearAll();
  _clearRoomCache();
  _clearEjects();
  guests._clearStore();
  _forgetPolicies();
  _setSupabaseClient(null);
  process.env = originalEnv;
  global.fetch = originalFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

afterAll(() => new Promise(done => server.close(done)));

describe('the token to join a call', () => {
  it.each([['Ana', ana, bea], ['Bea', bea, ana]])('silences Ana and Bea for each other when %s blocked the other, and nobody for Cat', async (_who, blocker, blocked) => {
    _start();
    _saveBlock(blocker, blocked);
    expect(await _tokenOf(ana)).toMatchObject({ user_id: ana.id, permissions: { canSend: ['audio'], canReceive: _without(bea) } });
    expect((await _tokenOf(bea)).permissions.canReceive).toEqual(_without(ana));
    expect((await _tokenOf(cat)).permissions).toEqual({ canSend: ['audio'] });
  });

  it('is there for an adult whom memory forgot', async () => {
    _start();
    await _load(...accounts);
    _forgetPolicies();
    await _join(ana).expect(200);
  });

  it.each([
    ['a teen', () => { db.safety[ana.id] = { ...ADULT, ageGroup: '13_to_17' }; }],
    ['a player without an answer', () => { delete db.safety[ana.id]; }],
    ['a player whose voice is off', () => { db.restrictions[ana.id] = ['voice']; }],
    ['a suspended player', () => { db.restrictions[ana.id] = ['suspended']; }],
  ])('is refused to %s before anything is asked of Daily', async (_who, change) => {
    _start();
    // Memory still has the adult from before.
    await _load(ana);
    change();
    const { body } = await _join(ana).expect(403);
    expect(body).toEqual({ error: expect.any(String), code: 'voice_off' });
    expect(daily.requests).toEqual([]);
    expect(db.calls).not.toContain('reserve_metered_voice_window');
  });

  it.each([
    ['the player cannot be checked', () => db.failing.add('player_safety')],
    ['it is unknown who blocked the player', () => db.unknown.add(bea.id)],
  ])('is refused while %s', async (_what, change) => {
    _start();
    await _load(ana);
    change();
    expect((await _join(ana).expect(503)).body.code).toBe('safety_unavailable');
    expect(daily.requests).toEqual([]);
  });

  it.each([
    ['is over', (gs) => { gs.status = 'completed'; }],
    ['is gone', () => _clearAll()],
    ['made room for the next one', () => _start()],
  ])('is refused when the game %s once the player is checked', async (_what, change) => {
    const gs = _start();
    const answer = _gate();
    db.held.set('player_safety', answer.promise);
    const join = _join(ana).then(response => response);
    await _until(() => db.calls.includes('player_safety'));
    change(gs);
    answer.release();
    expect(await join).toMatchObject({ status: 409, body: { error: 'Voice unavailable' } });
    expect(daily.requests).toEqual([]);
    expect(db.calls).not.toContain('reserve_metered_voice_window');
  });

  it('is asked of nobody when the page closes while the player is checked', async () => {
    _start();
    const answer = _gate();
    db.held.set('player_safety', answer.promise);
    const closed = new Promise(resolve => { server.prependOnceListener('request', (_req, res) => res.once('close', resolve)); });
    const page = new AbortController();
    const join = originalFetch(`http://127.0.0.1:${server.address().port}/api/rooms/${CODE}/voice/join`, {
      method: 'POST', headers: { Authorization: `Bearer ${ana.token}` }, signal: page.signal,
    });
    await _until(() => db.calls.includes('player_safety'));
    page.abort();
    await expect(join).rejects.toMatchObject({ name: 'AbortError' });
    await closed;
    answer.release();
    await _settled();
    expect(daily.requests).toEqual([]);
    expect(db.calls).not.toContain('reserve_metered_voice_window');
    expect(console.error).not.toHaveBeenCalled();
  });

  /** Ana's request to join waits for the allowance. */
  async function _joinSlowly() {
    _start();
    const answer = _gate();
    db.held.set('reserve_metered_voice_window', answer.promise);
    const join = _join(ana).then(response => response);
    await _until(() => db.calls.includes('reserve_metered_voice_window'));
    return () => { answer.release(); return join; };
  }

  it('has a block that lands while the allowance is checked', async () => {
    const _finish = await _joinSlowly();
    await _block(bea, ana).expect(200);
    expect((await _finish()).status).toBe(200);
    expect(_requests('/meeting-tokens')[0].body.properties.permissions.canReceive).toEqual(_without(bea));
  });

  it('is refused when the player loses voice while the allowance is checked', async () => {
    const _finish = await _joinSlowly();
    db.restrictions[ana.id] = ['voice'];
    await _load(ana);
    expect(await _finish()).toMatchObject({ status: 403, body: { code: 'voice_off' } });
    expect(_requests('/meeting-tokens')).toEqual([]);
  });

  it('leaves no trace of the players in the log when Daily refuses it', async () => {
    _start();
    _saveBlock(ana, bea);
    daily.refusal = 400;
    await _join(ana).expect(502);
    expect(console.error).toHaveBeenCalled();
    _expectNoPlayerInLogs();
  });

  it('tells Daily no name, and neither does anything else', async () => {
    _start();
    _enter(ana, bea);
    expect((await _tokenOf(ana)).user_name).toBe('Player');
    await _block(ana, bea).expect(200);
    await _updated(2);
    await _joined(bea).expect(200);
    await stopVoice(ana.id);
    await _settled();
    for (const { displayName } of getGame(CODE).players) expect(JSON.stringify(daily.requests)).not.toContain(displayName);
  });
});

describe('a block during a call', () => {
  beforeEach(async () => {
    _start();
    await _load(...accounts);
    _enter(...accounts);
  });

  it('reaches both players and nobody else, and so does the unblock', async () => {
    const _sent = () => _requests('/update-permissions').map(({ body }) => body);
    await _block(ana, bea).expect(200);
    await _updated(2);
    expect(_requests('/update-permissions')[0]).toMatchObject({ method: 'POST', path: `/rooms/${getGame(CODE).voiceRoomKey}/update-permissions` });
    expect(_sent()).toEqual([{ data: { [ana.session]: { canReceive: _without(bea) } } }, { data: { [bea.session]: { canReceive: _without(ana) } } }]);
    await _unblock(ana, bea).expect(200);
    await _updated(4);
    // Without `byUserId`, Daily would answer "sent" and change nothing.
    const everyone = { canReceive: { base: true, byUserId: {} } };
    expect(_sent().slice(2)).toEqual([{ data: { [ana.session]: everyone } }, { data: { [bea.session]: everyone } }]);
  });

  it('keeps apart whoever is still blocked', async () => {
    await _block(ana, bea).expect(200);
    await _updated(2);
    await _block(ana, cat).expect(200);
    await _updated(4);
    await _unblock(ana, bea).expect(200);
    await _updated(6);
    expect(_told()).toEqual(_inTurn(
      PAIR, { [ana.session]: _without(bea, cat), [cat.session]: _without(ana) }, { [ana.session]: _without(cat), [bea.session]: EVERYONE },
    ));
  });

  it('holds until both have unblocked', async () => {
    _saveBlock(bea, ana);
    await _load(bea);
    await _block(ana, bea).expect(200);
    await _updated(2);
    await _unblock(ana, bea).expect(200);
    await _updated(4);
    expect(_told()).toEqual(_inTurn(PAIR, PAIR));
    await _unblock(bea, ana).expect(200);
    await _updated(6);
    expect(_told()).toEqual(_inTurn(PAIR, PAIR, { [ana.session]: EVERYONE, [bea.session]: EVERYONE }));
  });

  it('is answered and shown before Daily answers, and the last change is sent last', async () => {
    const frames = [];
    registerConnection(CODE, ana.id, { readyState: 1, send: frame => frames.push(JSON.parse(frame)) });
    const first = _gate();
    daily.held.set(ana.session, first.promise);
    await _block(ana, bea).expect(200);
    await _updated(2);
    expect(frames[0]).toEqual({ type: 'blocked_players', blockedPlayerIds: [bea.id] });
    await _unblock(ana, bea).expect(200);
    await _block(ana, cat).expect(200);
    await _settled();
    // Nobody else waits for the answer about Ana.
    expect(_told()).toEqual({ [ana.session]: [_without(bea)], [bea.session]: [_without(ana), EVERYONE], [cat.session]: [_without(ana)] });
    first.release();
    await _updated(5);
    // Both changes in one request.
    expect(_told()[ana.session]).toEqual([_without(bea), _without(cat)]);
  });

  const ALL_THREE = { [ana.session]: _without(bea, cat), [bea.session]: _without(ana), [cat.session]: _without(ana) };

  /** Ana blocks Bea while Daily does not answer. */
  async function _failOnce() {
    daily.isFailing = true;
    await _block(ana, bea).expect(200, { blocked: true });
    await _until(() => console.warn.mock.calls.length);
    await _settled();
  }

  it('is saved although Daily does not answer, the game stays as it was, and it is sent again a second later', async () => {
    const before = JSON.stringify(getGame(CODE));
    await _failOnce();
    expect(db.player_blocks).toMatchObject([{ blocker_id: ana.id, blocked_id: bea.id }]);
    expect(JSON.stringify(getGame(CODE))).toBe(before);
    _expectNoPlayerInLogs();
    daily.isFailing = false;
    await _pass(999);
    expect(_told()).toEqual({});
    await _pass(1);
    expect(_told()).toEqual(_inTurn(PAIR));
    await _pass(60_000);
    expect(_told()).toEqual(_inTurn(PAIR));
  });

  it('is sent four times at most, and a new change starts over for everyone in the call', async () => {
    // One for each try of each player.
    const _tries = () => _requests('/presence').length;
    await _failOnce();
    await _pass(1_000);
    await _pass(3_000);
    expect(_tries()).toBe(2 * 3);
    await _pass(9_000);
    expect(_tries()).toBe(2 * 3);
    // Goes out in the middle of the pause, and brings Bea along.
    await _block(ana, cat).expect(200);
    await _until(() => _tries() === 6 + 3);
    await _settled();
    for (const [i, pause] of [1_000, 3_000, 10_000].entries()) {
      await _pass(pause - 1);
      expect(_tries()).toBe(6 + 3 * (i + 1));
      await _pass(1);
      expect(_tries()).toBe(6 + 3 * (i + 2));
    }
    await _pass(60_000);
    expect(_tries()).toBe(6 + 3 * 4);
    expect(console.warn.mock.lastCall).toEqual([expect.stringContaining('Gave up')]);
    _expectNoPlayerInLogs();
    daily.isFailing = false;
    await _unblock(ana, bea).expect(200);
    await _updated(2);
    expect(_told()).toEqual(_inTurn({ [ana.session]: _without(cat), [bea.session]: EVERYONE }));
  });

  it('does not keep the server running while it waits to be sent again', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    await _failOnce();
    const { value: timer } = timers.mock.results[timers.mock.calls.findIndex(([, ms]) => ms === 1_000)];
    expect(timer.hasRef()).toBe(false);
  });

  it('goes out at once with the next change after a failure', async () => {
    await _failOnce();
    daily.isFailing = false;
    await _block(ana, cat).expect(200);
    await _updated(3);
    expect(_told()).toEqual(_inTurn(ALL_THREE));
    await _pass(60_000);
    expect(_told()).toEqual(_inTurn(ALL_THREE));
  });

  it.each(['presence', 'update-permissions'])('does not wait when another one came before the failure of %s', async (action) => {
    const answer = _gate();
    daily.held.set(action, answer.promise);
    await _block(ana, bea).expect(200);
    await _until(() => _requests(`/${action}`).length === 2);
    await _block(ana, cat).expect(200);
    answer.fail(new DOMException('Timed out', 'TimeoutError'));
    await _settled();
    // The failure was Ana's, whose limits changed once more.
    const told = _told();
    expect([ana, bea, cat].map(({ session }) => told[session].at(-1))).toEqual([ana, bea, cat].map(({ session }) => ALL_THREE[session]));
  });

  it.each([429, 400])('is sent again only to the session that Daily refused, with %i', async (status) => {
    const second = randomUUID();
    daily.present.push({ id: second, userId: bea.id });
    daily.gone.add(bea.session);
    daily.refusal = status;
    await _block(ana, bea).expect(200);
    await _updated(3);
    await _pass(1_000);
    daily.refusal = null;
    await _pass(3_000);
    await _pass(60_000);
    expect(_told()).toEqual({ [ana.session]: [_without(bea)], [second]: [_without(ana)], [bea.session]: Array(3).fill(_without(ana)) });
  });

  it('is never undone by an unblock that waited for Daily\'s list', async () => {
    await _block(ana, bea).expect(200);
    await _updated(2);
    const list = _gate();
    daily.held.set('presence', list.promise);
    await _unblock(ana, bea).expect(200);
    await _until(() => !daily.held.has('presence'));
    await _block(ana, bea).expect(200);
    const update = _gate();
    daily.held.set(ana.session, update.promise);
    list.release();
    await _until(() => !daily.held.has(ana.session));
    daily.isFailing = true;
    update.release();
    await _pass(60_000);
    // The list that waited was for Ana's limits.
    expect(_told()[ana.session]).toEqual([_without(bea), _without(bea)]);
    expect(_told()[bea.session].at(-1)).toEqual(_without(ana));
  });

  it('is sent on the second try when the answer to the first got lost', async () => {
    db.lost.add('player_blocks');
    await _block(ana, bea).expect(503);
    await _settled();
    expect(_told()).toEqual({});
    await _block(ana, bea).expect(200);
    await _updated(2);
    expect(_told()).toEqual(_inTurn(PAIR));
  });

  it('covers players whose seats a bot plays, because their call can still run', async () => {
    const _seatOf = ({ id }) => getGame(CODE).players.find(({ playerId }) => playerId === id);
    Object.assign(_seatOf(ana), { isBot: true, botReplacedAt: Date.now() });
    Object.assign(_seatOf(bea), { isBot: true, abandoned: true });
    await _block(ana, bea).expect(200);
    await _updated(2);
    expect(_told()).toEqual(_inTurn(PAIR));
  });

  it('sends no map while it is unknown who else blocked whom', async () => {
    _forgetPolicies();
    db.unknown.add(cat.id);
    await _block(ana, bea).expect(200);
    await _settled();
    expect(daily.requests).toEqual([]);
    db.unknown.clear();
    await _pass(1_000);
    expect(_told()).toEqual(_inTurn(PAIR));
  });

  it.each([
    ['only one of them is in the call', () => { daily.present = daily.present.slice(0, 1); }, { [ana.session]: [_without(bea)] }],
    ['neither is in the call', () => { daily.present = []; }, {}],
    ['nobody has been in the call yet', () => { daily.isRoomGone = true; }, {}],
  ])('is no failure when %s', async (_when, change, told) => {
    change();
    await _block(ana, bea).expect(200);
    await _until(() => _requests('/presence').length);
    await _settled();
    expect(_told()).toEqual(told);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('that a guest brought to an account reaches the call', async () => {
    const recoveryKey = 'recovery-key-of-the-guest-on-this-test-device';
    _saveBlock(ana, { id: guests.guestIdOf(recoveryKey) });
    await _load(ana);
    await _post('/api/safety/merge-guest', bea, { guestRecoveryKey: recoveryKey }).expect(200);
    await _updated(2);
    expect(_told()).toEqual(_inTurn(PAIR));
  });

  describe.each([
    ['whom Ana blocked', ana, guest => [ana, guest]],
    ['who had blocked Ana', bea, guest => [guest, ana]],
  ])('of a guest %s', (_who, blocker, _pairOf) => {
    const recoveryKey = 'recovery-key-of-the-guest-on-this-test-device';
    const frames = [];
    const _merge = () => _post('/api/safety/merge-guest', bea, { guestRecoveryKey: recoveryKey });

    beforeEach(async () => {
      frames.length = 0;
      _saveBlock(..._pairOf({ id: guests.guestIdOf(recoveryKey) }));
      await _load(...accounts);
      registerConnection(CODE, blocker.id, { readyState: 1, send: frame => frames.push(JSON.parse(frame)) });
    });

    it('reaches the call and the blocker\'s page although a load saw it before the merge was answered', async () => {
      db.lost.add('merge_guest_safety');
      await _merge().expect(503);
      await request(server).get('/api/safety/me').set('Authorization', `Bearer ${blocker.token}`).expect(200);
      await _settled();
      expect([_told(), frames]).toEqual([{}, []]);
      await _merge().expect(200);
      await _updated(2);
      expect(_told()).toEqual(_inTurn(PAIR));
      const [{ blockedPlayerIds }, ...others] = frames.filter(({ type }) => type === 'blocked_players');
      expect(blockedPlayerIds).toContain(blocker === ana ? bea.id : ana.id);
      expect(others).toEqual([]);
    });

    it('costs nothing when they share no game', async () => {
      _clearAll();
      await _merge().expect(200);
      await _settled();
      expect([daily.requests, frames]).toEqual([[], []]);
    });
  });

  it('that memory lacked is sent when the blocked player takes a seat', async () => {
    db.rooms.push({
      id: randomUUID(), code: LOBBY, status: 'waiting', player_count: 6, card_removal_variant: 'remove_7s', is_matchmaking: false,
      host_user_id: bea.id, host_guest_id: null, memory_hints_enabled: true, voice_enabled: false, game_updates: [],
    });
    _saveBlock(ana, bea);
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/room/${LOBBY}?token=${bea.token}`);
    sockets.push(ws);
    await once(ws, 'message');
    await _updated(2);
    expect(_told()).toEqual(_inTurn(PAIR));
  });

  it('that a load already put in memory is sent all the same', async () => {
    _saveBlock(ana, bea);
    await _load(ana);
    await _settled();
    expect(daily.requests).toEqual([]);
    live.refreshOwnView(ana.id, [bea.id]);
    await _updated(2);
    expect(_told()).toEqual(_inTurn(PAIR));
  });
});

it('a block asks nothing of Daily for a guest, or for a game without voice', async () => {
  const { token, session } = guests.createGuestSession('Dandelion Typed', null, 'recovery-key-of-dan-on-this-test-device', {
    ageGroup: 'adult', rulesVersion: RULES_VERSION, answeredAt: Date.now(),
  });
  const dan = { id: session.sessionId, token, displayName: 'Dandelion Typed', isGuest: true };
  const gs = _start({ others: [dan] });
  await _block(ana, dan).expect(200);
  await _block(dan, bea).expect(200);
  Object.assign(gs, { voiceEnabled: false, voiceRoomKey: null });
  await _block(ana, bea).expect(200);
  await _settled();
  expect(daily.requests).toEqual([]);
});

describe('the event that a player joined the call', () => {
  const _rows = () => db.room_voice_sessions;

  it('sends the limits of now to them and to whoever they are kept from, also before Daily lists them', async () => {
    const { roomId } = _start();
    await _tokenOf(bea);
    _enter(ana, cat);
    await _block(ana, bea).expect(200);
    await _updated(1);
    await _joined(bea).expect(200);
    await _updated(3);
    expect(_told()).toEqual(_inTurn({ [ana.session]: _without(bea) }, PAIR));
    expect(_rows()).toEqual([{
      session_id: bea.session, room_id: roomId, player_id: bea.id, joined_at: new Date(1798000000500).toISOString(),
    }]);
  });

  describe('before Daily lists them', () => {
    beforeEach(async () => {
      _start();
      await _load(...accounts);
      _enter(ana, cat);
      await _joined(bea).expect(200);
      await _updated(1);
    });

    it('still covers them when a block comes next', async () => {
      await _block(ana, bea).expect(200);
      await _updated(3);
      expect(_told()).toEqual(_inTurn({ [bea.session]: EVERYONE }, PAIR));
    });

    it('covers their newest visit when the event of an older one comes late', async () => {
      const older = { ...bea, session: randomUUID() };
      await _joined(older, { joinedAt: 1797999990 }).expect(200);
      await _until(() => _rows().length === 2);
      await _settled();
      await _block(ana, bea).expect(200);
      await _until(() => _told()[ana.session]);
      await _settled();
      expect(_told()[bea.session].at(-1)).toEqual(_without(ana));
      expect(_told()[older.session]).toBeUndefined();
    });

    it('sends their limits once more when Daily lists them, and no more after that', async () => {
      await _pass(1_000);
      const before = _told()[bea.session].length;
      _enter(bea);
      await _pass(3_000);
      expect(_told()).toEqual({ [bea.session]: Array(before + 1).fill(EVERYONE) });
      const { length } = daily.requests;
      await _pass(60_000);
      expect(daily.requests).toHaveLength(length);
    });

    it.each([
      ['their left event came', () => _event('participant.left', bea, { duration: 1 }).expect(200)],
      ['Daily listed them once', async () => { _enter(bea); await _pass(1_000); daily.present.pop(); }],
      ['Daily did not list them for a while', async () => { for (const ms of [1_000, 3_000, 10_000]) await _pass(ms); }],
    ])('forgets them once %s', async (_when, change) => {
      await change();
      await _settled();
      const before = _told();
      await _block(ana, bea).expect(200);
      await _until(() => _told()[ana.session]);
      await _pass(60_000);
      expect(_told()).toEqual({ ...before, [ana.session]: [_without(bea)] });
      expect(console.warn).not.toHaveBeenCalled();
    });

    it.each([400, 404])('gets the others their limits when Daily refuses a session that left, with %i', async (status) => {
      daily.gone.add(bea.session);
      daily.refusal = status;
      await _block(ana, bea).expect(200);
      await _updated(2);
      expect(_told()[ana.session]).toEqual([_without(bea)]);
      await _pass(60_000);
      expect(_told()[ana.session]).toHaveLength(1);
    });
  });

  it.each([
    ['comes while the player is checked', async (visit) => {
      const answer = _gate();
      db.held.set('player_safety', answer.promise);
      await _joined(visit).expect(200);
      await _event('participant.left', visit, { duration: 0.1 }).expect(200);
      answer.release();
    }],
    ['came first', async (visit) => {
      await _event('participant.left', visit, { duration: 0.1 }).expect(200);
      await _joined(visit).expect(200);
    }],
    ['never comes', visit => _joined(visit).expect(200)],
  ])('names only the last visit of many that Daily never lists, when their left event %s', async (_when, _visit) => {
    _start();
    await _load(...accounts);
    _enter(ana);
    const visits = Array.from({ length: 7 }, () => ({ ...bea, session: randomUUID() }));
    for (const visit of visits) {
      await _visit(visit);
      await _until(() => _told()[visit.session]);
      await _pass(500);
    }
    /** The sessions that hear about this change. */
    async function _named(change) {
      const before = _requests('/update-permissions').length;
      await change(ana, bea).expect(200);
      await _settled();
      return new Set(_requests('/update-permissions').slice(before).flatMap(({ body }) => Object.keys(body.data)));
    }
    expect(await _named(_block)).toEqual(new Set([ana.session, visits.at(-1).session]));
    await _pass(60_000);
    expect(await _named(_unblock)).toEqual(new Set([ana.session]));
  });

  it.each([['refuses', 400], ['ignores', null]])('holds up nobody else when a player keeps leaving and joining, and Daily %s who left', async (_what, refusal) => {
    const LATENCY = 500;
    _start();
    await _load(...accounts);
    Object.assign(daily, { refusal, latency: LATENCY });
    const visits = [];
    let now = 0;
    /** Cat is there for 700 of every 1000 ms, and Daily's list is a second late. */
    async function _go(ms) {
      for (const end = now + ms; now < end; now += 100) {
        const second = Math.floor(now / 1_000);
        if (now % 1_000 === 0) await _joined(visits[second] = { ...cat, session: randomUUID() }).expect(200);
        if (now % 1_000 === 700) {
          daily.gone.add(visits[second].session);
          await _event('participant.left', visits[second], { duration: 0.7 }).expect(200);
        }
        const late = now % 1_000 < 700 && visits[second - 1];
        daily.present = [ana, bea, ...(late ? [late] : [])].map(({ id, session }) => ({ id: session, userId: id }));
        await _pass(100);
      }
    }
    await _go(3_300);
    for (const [change, update] of [[_block, PAIR], [_unblock, { [ana.session]: EVERYONE, [bea.session]: EVERYONE }], [_block, PAIR]]) {
      await change(ana, bea).expect(200);
      // Daily's list, and the update itself.
      await _go(2 * LATENCY);
      for (const { session } of [ana, bea]) expect(_told()[session]?.at(-1)).toEqual(update[session]);
      await _go(700);
    }
    for (const { session } of [ana, bea]) expect(_told()[session]).toHaveLength(3);
    await _pass(60_000);
    const { length } = daily.requests;
    await _pass(60_000);
    expect(daily.requests).toHaveLength(length);
  });

  it('lifts a limit that the token still carries', async () => {
    _start();
    _saveBlock(ana, bea);
    await _tokenOf(bea);
    await _unblock(ana, bea).expect(200);
    await _joined(bea).expect(200);
    await _updated(1);
    expect(_told()).toEqual({ [bea.session]: [EVERYONE] });
  });

  it('covers a block that no page has been told about, by whoever is not in memory', async () => {
    _start();
    _enter(ana, cat);
    _saveBlock(ana, bea);
    await _joined(bea).expect(200);
    await _updated(2);
    expect(_told()).toEqual(_inTurn(PAIR));
  });

  it('counts once when it comes twice, and keeps when they left', async () => {
    _start();
    _enter(ana);
    await _joined(ana).expect(200);
    await _until(() => _rows().length);
    await _event('participant.left', ana, { duration: 90 }).expect(200);
    await _until(() => _rows()[0].left_at);
    await _joined(ana).expect(200);
    await _settled();
    expect(_rows()).toMatchObject([{ session_id: ana.session, left_at: new Date(1798000090500).toISOString() }]);
  });

  it.each([
    ['their voice is off', ['voice']], ['they are suspended', ['suspended']],
  ])('takes a player out of the call when %s', async (_why, kinds) => {
    const { voiceRoomKey } = _start();
    db.restrictions[ana.id] = kinds;
    _enter(...accounts);
    await _joined(ana).expect(200);
    await _until(() => _requests('/eject').length);
    await _settled();
    expect(_requests('/eject')).toEqual([{ method: 'POST', path: `/rooms/${voiceRoomKey}/eject`, body: { user_ids: [ana.id] } }]);
    expect(_told()).toEqual({});
    expect(_rows()).toHaveLength(1);
  });

  it('takes nobody out and changes nothing when the player cannot be checked, and looks again later', async () => {
    _start();
    _saveBlock(ana, bea);
    db.failing.add('player_safety');
    _enter(...accounts);
    await _joined(ana).expect(200);
    await _until(() => db.calls.includes('player_safety'));
    await _settled();
    expect(daily.requests).toEqual([]);
    expect(_rows()).toHaveLength(1);
    db.failing.clear();
    await _pass(1_000);
    expect(_told()).toEqual(_inTurn({ ...PAIR, [cat.session]: EVERYONE }));
  });

  it('keeps when they left also when it comes after the event of that', async () => {
    const { roomId } = _start();
    await _event('participant.left', ana, { duration: 90 }).expect(200);
    await _until(() => _rows().length);
    await _joined(ana).expect(200);
    await _settled();
    expect(_rows()).toEqual([{
      session_id: ana.session, room_id: roomId, player_id: ana.id,
      joined_at: new Date(1798000000500).toISOString(), left_at: new Date(1798000090500).toISOString(),
    }]);
  });

  it.each([
    ['Daily does not answer', () => { daily.isFailing = true; }],
    ['the visit cannot be saved', () => { db.failing.add('room_voice_sessions'); }],
  ])('is answered with 200 when %s, and the player still has to go', async (_what, change) => {
    _start();
    db.restrictions[ana.id] = ['voice'];
    change();
    await _joined(ana).expect(200);
    await _until(() => _requests('/eject').length);
    await _settled();
    _expectNoPlayerInLogs();
  });

  it('does nothing without Daily\'s signature', async () => {
    _start();
    db.restrictions[ana.id] = ['voice'];
    await _joined(ana, {}, Buffer.from('another key')).expect(401);
    await _settled();
    expect([_rows(), daily.requests, db.calls]).toEqual([[], [], []]);
  });

  it('does nothing for a room that is not ours', async () => {
    db.restrictions[ana.id] = ['voice'];
    for (const room of [`OTHER1-${'a'.repeat(32)}`, 'literati-voice-OTHER1']) {
      await _joined(ana, { room }).expect(200);
      await _event('participant.left', ana, { room, duration: 90 }).expect(200);
    }
    await _settled();
    expect([_rows(), daily.requests]).toEqual([[], []]);
  });

  it('knows a room whose game is not in memory, and leaves the limits of the token alone', async () => {
    const room = `SAVED1-${'b'.repeat(32)}`;
    db.rooms.push({ id: randomUUID(), code: 'SAVED1' });
    await _joined(ana, { room }).expect(200);
    await _until(() => _rows().length);
    await _settled();
    expect(_rows()).toMatchObject([{ room_id: db.rooms[0].id, player_id: ana.id }]);
    expect(daily.requests).toEqual([]);
    db.restrictions[bea.id] = ['voice'];
    await _joined(bea, { room }).expect(200);
    await _until(() => _requests('/eject').length);
    expect(_requests('/eject')).toMatchObject([{ path: `/rooms/${room}/eject`, body: { user_ids: [bea.id] } }]);
  });
});

describe('stopVoice', () => {
  const LATER = 80_000;
  const _ejects = () => _requests('/eject').map(({ path, body }) => ({ room: path.split('/')[2], ...body }));

  it('takes the player out of the call now and once more when an old token has run out', async () => {
    const { voiceRoomKey } = _start();
    _start({ people: [bea, cat], code: 'VOICE2' });
    const anaGoes = { room: voiceRoomKey, user_ids: [ana.id] };
    await expect(stopVoice(ana.id)).resolves.toBe(true);
    jest.advanceTimersByTime(LATER - 1);
    await _settled();
    expect(_ejects()).toEqual([anaGoes]);
    // The game can be over by then.
    _clearAll();
    jest.advanceTimersByTime(1);
    await _until(() => _ejects().length === 2);
    jest.advanceTimersByTime(LATER * 10);
    await _settled();
    expect(_ejects()).toEqual([anaGoes, anaGoes]);
  });

  it.each([
    ['takes them out once more while voice is still off', true, 2],
    ['leaves a player alone who may talk again', false, 1],
  ])('%s', async (_what, isStillOff, times) => {
    _start();
    db.restrictions[ana.id] = ['voice'];
    await _load(ana);
    await stopVoice(ana.id);
    if (!isStillOff) db.restrictions = {};
    await _load(ana);
    await _pass(LATER);
    expect(_ejects()).toHaveLength(times);
  });

  it('says when Daily did not confirm it, and tries again all the same', async () => {
    _start();
    daily.isFailing = true;
    await expect(stopVoice(ana.id)).resolves.toBe(false);
    _expectNoPlayerInLogs();
    jest.advanceTimersByTime(LATER);
    await _until(() => _ejects().length === 2);
  });

  it.each([
    ['done when the player is not in the call', [cat], true],
    ['not done while the player is in the call', [ana, cat], false],
  ])('takes a try that Daily refused for %s', async (_what, present, isDone) => {
    _start();
    _enter(...present);
    daily.broken.add('eject');
    await expect(stopVoice(ana.id)).resolves.toBe(isDone);
    _expectNoPlayerInLogs();
    // The game is gone, so only a call that is not done is left to try.
    _clearAll();
    await stopVoice(ana.id);
    expect(_ejects()).toHaveLength(isDone ? 1 : 2);
  });

  it('goes on until Daily confirms it, also when the game is gone', async () => {
    const { voiceRoomKey } = _start();
    const anaGoes = { room: voiceRoomKey, user_ids: [ana.id] };
    daily.isFailing = true;
    await expect(stopVoice(ana.id)).resolves.toBe(false);
    _clearAll();
    await expect(stopVoice(ana.id)).resolves.toBe(false);
    // Nobody else goes with them.
    await expect(stopVoice(bea.id)).resolves.toBe(true);
    daily.isFailing = false;
    await expect(stopVoice(ana.id)).resolves.toBe(true);
    expect(_ejects()).toEqual([anaGoes, anaGoes, anaGoes]);
    await expect(stopVoice(ana.id)).resolves.toBe(true);
    expect(_ejects()).toHaveLength(3);
  });

  it('does not count as done while the first try is still running', async () => {
    _start();
    const answer = _gate();
    daily.held.set('eject', answer.promise);
    const first = stopVoice(ana.id);
    await _until(() => _ejects().length === 1);
    _clearAll();
    daily.isFailing = true;
    await expect(stopVoice(ana.id)).resolves.toBe(false);
    answer.release();
    await first;
  });

  it('goes back to the calls of all games, also of those that are gone, when an old token has run out', async () => {
    const rooms = [_start().voiceRoomKey];
    daily.isFailing = true;
    await stopVoice(ana.id);
    _clearAll();
    rooms.push(_start({ people: [ana, bea], code: 'VOICE2' }).voiceRoomKey);
    jest.advanceTimersByTime(1_000);
    await stopVoice(ana.id);
    _clearAll();
    daily.isFailing = false;
    const before = _ejects().length;
    // Only the first of the two timers.
    jest.advanceTimersByTime(LATER - 1_000);
    await _until(() => _ejects().length === before + 2);
    expect(_ejects().slice(before).map(({ room }) => room).toSorted()).toEqual(rooms.toSorted());
  });

  it('forgets a call that nobody can still be in', async () => {
    _start();
    daily.isFailing = true;
    await stopVoice(ana.id);
    _clearAll();
    const later = Date.now() + 4 * 60 * 60 * 1000;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    await expect(stopVoice(ana.id)).resolves.toBe(true);
    expect(_ejects()).toHaveLength(1);
  });

  it('has nothing to do for a player in no call', async () => {
    _start({ people: [bea, cat] });
    await expect(stopVoice(ana.id)).resolves.toBe(true);
    expect(_ejects()).toEqual([]);
    daily.isRoomGone = true;
    await expect(stopVoice(bea.id)).resolves.toBe(true);
  });

  it('does not keep the server running', async () => {
    jest.useRealTimers();
    const timers = jest.spyOn(global, 'setTimeout');
    _start();
    await stopVoice(ana.id);
    const { value: timer } = timers.mock.results[timers.mock.calls.findIndex(([, ms]) => ms === LATER)];
    expect(timer.hasRef()).toBe(false);
    clearTimeout(timer);
  });
});
