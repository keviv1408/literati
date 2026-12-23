'use strict';

// Every test gets an address of its own, because requests are limited by address.
process.env.TRUST_PROXY_HOPS = '1';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const request = require('supertest');
const WebSocket = require('ws');
const app = require('../index');
const { _setSupabaseClient } = require('../db/supabase');
const { fillWithBots } = require('../game/botFiller');
const gameServer = require('../game/gameSocketServer');
const { persistGameState } = require('../game/gameState');
const { _clearAll, getConnection, getGame } = require('../game/gameStore');
const { allHalfSuitIds, buildHalfSuitMap } = require('../game/halfSuits');
const rematches = require('../game/rematchStore');
const { generatedName } = require('../safety/names');
const policy = require('../safety/policy');
const { RULES_VERSION } = require('../safety/rules');
const { textKey } = require('../safety/textRules');
const { _clearEjects } = require('../safety/voiceLimits');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');
const { safetyDatabase } = require('./helpers/safetyDatabase');

const CODE = 'MODERA';
const ROOM = '99999999-9999-4999-8999-999999999999';
const VARIANT = 'remove_7s';
const LINE = 'aaaaaaaa-1111-4111-8111-111111111111';
const OTHER_LINE = 'bbbbbbbb-1111-4111-8111-111111111111';
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const UNDER_13 = { ageGroup: 'under_13', rulesVersion: RULES_VERSION };
const NOTE = 'They kept on shouting';
const NOT_FOUND = { error: 'Not found' };
const DOWN = { message: 'down' };
// What the Supabase client says when no answer came.
const LOST = { message: 'TimeoutError: The operation was aborted due to timeout', code: '' };
const DAY = 24 * 60 * 60 * 1000;
const ROUTES = [['get', 'queue'], ['post', 'case'], ['post', 'search'], ['post', 'actions'], ['post', 'retry']];
const accounts = ['Anastasia', 'Beatrix', 'Cemal', 'Modesty'].map((name, i) => ({
  id: `${String(i + 1).repeat(8)}-1111-4111-8111-111111111111`, token: `token-of-${name}`, displayName: `${name} Typed`,
}));
const [ana, bea, cem, mod] = accounts;

const server = http.createServer(app);
const originalEnv = process.env;
const originalFetch = global.fetch;
let port, db, gus, address, sockets, ejected, isDailyDown;
let tests = 0;

const _ago = days => new Date(Date.now() - days * DAY).toISOString();
const _clip = ({ id }, lineId) => `${id}/${lineId}.wav`;
const _audioUrl = (player, lineId) => `https://media.example/custom-taunts/${_clip(player, lineId)}`;
const _person = ({ id, displayName, isGuest = false }) => ({ playerId: id, name: displayName, isGuest });

function _send(method, path, player, body) {
  const req = request(server)[method](path).set('X-Forwarded-For', address);
  if (player) req.set('Authorization', `Bearer ${player.token}`);
  return method === 'get' ? req : req.send(body);
}

const _ask = (path, body, player = mod) => _send(path === 'queue' ? 'get' : 'post', `/api/moderation/${path}`, player, body);
const _act = (action, player, body) => _ask('actions', { action, playerId: player.id, note: NOTE, ...body });
const _suspend = player => _act('suspend', player, { days: null });

/** Acts, and expects every step to confirm. */
async function _do(action, player, body) {
  const { body: result } = await _act(action, player, { days: null, ...body }).expect(200);
  expect(result).toEqual({ logId: expect.any(String), pending: [] });
  return result;
}

const _retry = async ({ logId }, pending) => { await _ask('retry', { logId }).expect(200, { logId, pending }); };
const _liftFirst = player => _do('lift', player, { restrictionId: db.player_restrictions[0].id });

/** Works with fake timers too. */
async function _until(probe) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const found = probe();
    if (found) return found;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Timed out');
}

const _settled = () => new Promise(resolve => setTimeout(resolve, 60));

/** Keeps the next calls of one kind waiting until the function it returns is called. */
function _hold(name) {
  let release;
  db.held[name] = new Promise(resolve => { release = resolve; });
  return release;
}

function _open(route, player, { code = CODE, ...query } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${route}/${code}?${new URLSearchParams({ token: player.token, ...query })}`);
  const frames = [];
  sockets.push(ws);
  Object.assign(player, { ws, frames, seen: 0, closed: once(ws, 'close').then(([closeCode]) => closeCode) });
  ws.on('message', data => frames.push(JSON.parse(data)));
}

async function _join(route, player, options) {
  _open(route, player, options);
  await _until(() => player.frames.some(({ type }) => type === (route === 'room' ? 'room_players' : 'game_init')));
}

/** Everything the server sent to these players before now has arrived. */
async function _arrived(...players) {
  await Promise.all(players.map(({ ws }) => {
    ws.ping();
    return once(ws, 'pong');
  }));
}

function _mark(...players) {
  for (const player of players) player.seen = player.frames.length;
}

const _new = ({ frames, seen }) => frames.slice(seen).filter(({ type }) => type !== 'heartbeat');
const _last = ({ frames }, type) => frames.findLast(frame => frame.type === type);

function _addRoom(host, fields = {}) {
  db.rooms.push({
    id: ROOM, code: CODE, status: 'waiting', player_count: 6, card_removal_variant: VARIANT, is_matchmaking: false, voice_enabled: false,
    host_user_id: host.isGuest ? null : host.id, host_guest_id: host.isGuest ? host.id : null, game_updates: [], ...fields,
  });
}

/** A lobby with these players, the first of whom is the host. */
async function _fillLobby(...players) {
  _addRoom(players[0]);
  for (const player of players) await _join('room', player);
  await _arrived(...players);
}

const _rosterOf = player => _last(player, 'room_players');
const _seatedIn = ({ players, reconnecting }) => [...players, ...reconnecting].map(({ userId }) => userId);

/** A running game with these players, the first of whom is the host and has the turn. Bots have the other seats. */
async function _startGame(...people) {
  _addRoom(people[0], { status: 'starting' });
  await policy.loadPolicies(db, people.map(({ id, isGuest }) => ({ playerId: id, answer: isGuest && { ...ADULT, answeredAt: Date.now() } })));
  const seats = people.map(({ id, displayName, isGuest = false, customTaunts }, seatIndex) => ({
    seatIndex, playerId: id, displayName, avatarId: 'avatar-3', teamId: 1 + seatIndex % 2, isBot: false, isGuest, ...(customTaunts && { customTaunts }),
  }));
  const gs = await gameServer.startGame({
    roomCode: CODE, roomId: ROOM, generation: randomUUID(), variant: VARIANT, playerCount: 6, hostPlayerId: people[0].id, voiceEnabled: true,
    seats: [...seats, ...fillWithBots(6, new Map(seats.map(seat => [seat.seatIndex, seat])))],
  }, db);
  gs.currentTurnPlayerId = people[0].id;
  return gs;
}

async function _playGame(...people) {
  const gs = await _startGame(...people);
  for (const player of people) await _join('game', player);
  await _arrived(...people);
  return gs;
}

const _seatOf = ({ id }, gs = getGame(CODE)) => gs.players.find(({ playerId }) => playerId === id);
/** The seat as this viewer saw it last. */
const _seenBy = (viewer, { id }) => _last(viewer, 'game_players').players.find(({ playerId }) => playerId === id);
const _isBotForGood = (player, gs) => _seatOf(player, gs).isBot && _seatOf(player, gs).abandoned === true;

async function _goAway(...players) {
  for (const { ws } of players) ws.terminate();
  await _until(() => !players.some(({ id }) => getConnection(CODE, id)));
}

/** The first seat declares the last half-suit, and the vote on a rematch begins. */
async function _finish(gs) {
  const holder = gs.players[0].playerId;
  const [last, ...declared] = allHalfSuitIds();
  const cards = buildHalfSuitMap(VARIANT).get(last);
  gs.declaredSuits = new Map(declared.map((id, i) => [id, { teamId: 1 + i % 2, declaredBy: holder }]));
  for (const id of gs.hands.keys()) gs.hands.set(id, new Set(id === holder ? cards : []));
  gs.currentTurnPlayerId = holder;
  await gameServer.handleDeclare(gs.roomCode, holder, last, Object.fromEntries(cards.map(card => [card, holder])), null);
  expect(gs.status).toBe('completed');
  gameServer._openRematchVote(gs);
}

/** These players agree, and the host starts the rematch. */
async function _rematch(...players) {
  for (const { id, ws } of players) await gameServer.handleRematchVote(CODE, id, true, ws);
  const { hostPlayerId, roundId } = rematches.getVoteSummary(CODE);
  await gameServer.handleRematchInitiate(CODE, hostPlayerId, roundId, getConnection(CODE, hostPlayerId));
}

function _stopGame() {
  const gs = getGame(CODE);
  if (gs) {
    gameServer._cancelAskHandoff(gs);
    gameServer.cancelTurnTimer(CODE);
    gameServer.cancelBotTimer(CODE);
  }
  gameServer._clearAllReconnectWindows();
  gameServer._clearAllSeatHolds();
  _clearAll();
}

/** The games and policies in memory are gone, and the database stays. */
async function _restart(...players) {
  await _goAway(...players);
  _stopGame();
  policy.dropIdlePolicies(new Set());
}

function _addReport(player, values = {}) {
  const row = {
    id: randomUUID(), reporter_id: cem.id, reporter_is_guest: false, reported_id: player.id, reported_is_guest: player.isGuest ?? false,
    kind: 'other', reason: 'harassment', note: null, room_id: ROOM, room_code: CODE, subject_key: ROOM, evidence: { name: player.displayName },
    status: 'open', created_at: _ago(1), closed_at: null, closed_by: null, ...values,
  };
  db.player_reports.push(row);
  return row;
}

function _addLine(player, lineId, text, values = {}) {
  db.user_avatar_taunts.push({ user_id: player.id, avatar_id: 'avatar-3', outcome: 'given', slot: 0, text, audio_path: _clip(player, lineId), ...values });
}

function _addSeat(player, { name = player.displayName, days = 1 } = {}) {
  db.room_players.push({
    room_id: randomUUID(), room_code: CODE, player_id: player.id, is_guest: player.isGuest ?? false, display_name: name, last_seen_at: _ago(days),
  });
}

const _logged = () => JSON.stringify([console.log, console.info, console.warn, console.error].map(({ mock }) => mock.calls));

beforeAll(async () => {
  app.attachPlayerSockets(server);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  ({ port } = server.address());
});

afterAll(() => new Promise(resolve => {
  server.closeAllConnections();
  server.close(resolve);
}));

beforeEach(() => {
  for (const method of ['log', 'info', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
  process.env = { ...originalEnv, DAILY_API_KEY: 'test-key', DAILY_DOMAIN: 'literati.daily.co' };
  policy._setTestDefault(null);
  policy.dropIdlePolicies(new Set());
  db = safetyDatabase(Object.fromEntries(accounts.map(({ token, id }) => [token, id])));
  db.safety = Object.fromEntries(accounts.map(({ id }) => [id, { ...ADULT }]));
  db.user_profiles = accounts.map(({ id, displayName }) => ({ id, display_name: displayName, nickname_suggestion: null, age_group: 'adult' }));
  db.moderators = [{ user_id: mod.id }];
  _setSupabaseClient(db);
  ejected = [];
  isDailyDown = false;
  global.fetch = jest.fn(async (url, { body } = {}) => {
    if (isDailyDown) throw new DOMException('Timed out', 'TimeoutError');
    if (String(url).endsWith('/eject')) ejected.push(...JSON.parse(body).user_ids);
    return Response.json({ data: [] });
  });
  address = `10.1.0.${++tests}`;
  const recoveryKey = `the-recovery-key-on-the-device-of-test-${tests}`;
  const displayName = 'Gustav Typed';
  const { token, session } = guests.createGuestSession(displayName, null, recoveryKey, { ...ADULT, answeredAt: Date.now() });
  gus = { id: session.sessionId, token, displayName, isGuest: true, recoveryKey };
  sockets = [];
});

afterEach(async () => {
  jest.useRealTimers();
  for (const ws of sockets) ws.terminate();
  await _until(() => !lobby.roomClients.size);
  _stopGame();
  rematches._clearAll();
  lobby._resetRoomState();
  _clearEjects();
  guests._clearStore();
  _setSupabaseClient(null);
  process.env = originalEnv;
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('for anyone but a moderator, the review page', () => {
  /** What the address tells, without what every request changes. */
  async function _answerOf(...args) {
    const { status, headers, text } = await _send(...args);
    const names = Object.keys(headers).filter(name => !/date|remaining|reset/.test(name));
    return { status, text, headers: Object.fromEntries(names.map(name => [name, headers[name]])) };
  }

  it('does not exist, whatever they send', async () => {
    const suspension = { playerId: ana.id, action: 'suspend', days: null, note: NOTE };
    const nothing = await _answerOf('post', '/api/nothing', bea, {});
    expect(nothing).toMatchObject({ status: 404, text: JSON.stringify(NOT_FOUND) });
    for (const player of [null, { token: 'forged' }, gus, bea]) {
      for (const [method, route] of ROUTES) {
        for (const body of [{}, suspension, { playerId: 7, logId: [] }]) {
          expect(await _answerOf(method, `/api/moderation/${route}`, player, body)).toEqual(nothing);
        }
      }
    }
    expect(db.calls).not.toContain('apply_moderation');
    expect(db.moderator_log).toEqual([]);
    // Only an account can be a moderator, so nobody else costs a request to the database.
    expect(new Set(db.calls)).toEqual(new Set(['moderators']));
    expect(db.calls).toHaveLength(ROUTES.length * 3);
  });

  it('stays closed while the check fails, and closes as soon as they are no longer a moderator', async () => {
    db.failing.moderators = DOWN;
    for (const player of [mod, bea]) await _ask('queue', undefined, player).expect(404, NOT_FOUND);
    delete db.failing.moderators;
    await _ask('queue').expect(200);
    db.moderators = [];
    await _ask('queue').expect(404, NOT_FOUND);
    db.moderators = [{ user_id: mod.id }];
    jest.spyOn(db.auth, 'getUser').mockRejectedValue(new Error('down'));
    await _ask('queue').expect(404, NOT_FOUND);
  });

  it('is also gone when only the action finds out', async () => {
    db.failing.apply_moderation = { code: '42501', message: 'Not a moderator' };
    await _suspend(bea).expect(404, NOT_FOUND);
  });
});

describe('a request', () => {
  it('with a wrong body changes nothing', async () => {
    const right = { playerId: bea.id, action: 'suspend', days: null, note: NOTE };
    const wrong = [
      { playerId: 'bea' }, { playerId: undefined }, { action: 'ban' }, { action: undefined }, { action: ['suspend'] },
      { note: undefined }, { note: '  \n' }, { note: 'x'.repeat(501) }, { note: { text: NOTE } },
      { days: undefined }, { days: 2 }, { days: '7' }, { action: 'voice_off', days: undefined }, { action: 'lines_off', days: 0 },
      { reportIds: 'all' }, { reportIds: ['all'] }, { reportIds: [null] }, { action: 'dismiss' }, { action: 'dismiss', reportIds: [] },
      { action: 'remove_name' }, { action: 'remove_name', name: ' ' }, { action: 'remove_name', name: '\0' }, { action: 'remove_name', name: 7 },
      { action: 'remove_line' }, { action: 'remove_line', lineId: 'line' }, { action: 'lift' }, { action: 'lift', restrictionId: 7 },
    ];
    const requests = [
      ...wrong.map(values => ['actions', { ...right, ...values }]), ['actions', undefined], ['case', {}], ['case', { playerId: 7 }], ['retry', {}], ['retry', { logId: 'x' }],
      ['search', {}], ['search', { name: '' }], ['search', { name: 7 }], ['search', { playerId: 'x' }],
    ];
    for (const [route, body] of requests) {
      const res = await _ask(route, body).expect(400);
      expect(res.body).toEqual({ error: 'Validation failed', details: expect.arrayContaining([expect.any(String)]) });
    }
    expect(db.calls).not.toContain('apply_moderation');
  });

  it('says so when the database is down, and nothing at the table changes', async () => {
    await _fillLobby(ana, bea);
    _mark(ana, bea);
    db.failing.apply_moderation = { code: '57014', message: 'down', details: `Failing row contains (${NOTE}).` };
    const unavailable = { error: expect.any(String), code: 'safety_unavailable' };
    expect((await _suspend(bea).expect(503)).body).toEqual(unavailable);
    await _arrived(ana, bea);
    expect([ana, bea].map(_new)).toEqual([[], []]);
    expect(policy.seatRefusal(policy.getPolicy(bea.id))).toBeNull();
    db.failing.player_reports = db.failing.moderator_log = DOWN;
    for (const [route, body] of [['queue'], ['case', { playerId: bea.id }], ['retry', { logId: randomUUID() }]]) {
      expect((await _ask(route, body).expect(503)).body).toEqual(unavailable);
    }
    expect(_logged()).toContain('57014');
    expect(_logged()).not.toContain(NOTE);
  });
});

describe('the queue', () => {
  it('has the open reports, oldest first, with everything they hold', async () => {
    const line = { lineId: LINE, text: 'Nice try', avatarId: 'avatar-3', outcome: 'denied', audioUrl: _audioUrl(bea, LINE) };
    const newer = _addReport(bea, { reporter_id: gus.id, reporter_is_guest: true, created_at: _ago(1) });
    const older = _addReport(bea, { kind: 'line', evidence: { name: 'Bea Before', line }, created_at: _ago(3), note: NOTE });
    const ofGuest = _addReport(gus, { kind: 'name', reporter_id: null, created_at: _ago(2), room_code: null, room_id: null });
    const ofUnknown = _addReport({ id: randomUUID(), displayName: 'Only In The Report', isGuest: true });
    _addReport(bea, { status: 'dismissed', closed_at: _ago(1) });
    _addSeat(gus, { name: 'Gus Before', days: 4 });
    _addSeat(gus, { name: 'Gus Now', days: 2 });
    db.report_alerts = [{ last_error: 'Resend answered 403' }];
    const gusNow = { playerId: gus.id, name: 'Gus Now', isGuest: true };
    const _report = ({ id, kind, created_at: createdAt }, values) => ({
      id, kind, reason: 'harassment', note: null, roomCode: CODE, createdAt, status: 'open', closedAt: null, reporter: _person(cem), ...values,
    });
    const { body } = await _ask('queue').expect(200);
    expect(body).toEqual({
      alerts: { configured: false, lastError: 'Resend answered 403' },
      players: [
        { ..._person(bea), reports: [
          _report(older, { note: NOTE, evidence: { name: 'Bea Before', line } }),
          _report(newer, { reporter: gusNow, evidence: { name: bea.displayName } }),
        ] },
        { ...gusNow, reports: [_report(ofGuest, { roomCode: null, reporter: null, evidence: { name: gus.displayName } })] },
        { playerId: ofUnknown.reported_id, name: 'Only In The Report', isGuest: true, reports: [_report(ofUnknown, { evidence: { name: 'Only In The Report' } })] },
      ],
    });
  });

  it('names everyone in a voice report, and knows when they left since', async () => {
    const joined = _ago(1);
    const left = _ago(0.5);
    const gone = randomUUID();
    db.room_voice_sessions = [[bea, ROOM], [cem, ROOM], [ana, randomUUID()]].map(([{ id }, roomId]) =>
      ({ session_id: randomUUID(), room_id: roomId, player_id: id, joined_at: joined, left_at: left }));
    const times = { joinedAt: joined, leftAt: null };
    const voice = [{ isReporter: true, ...times }, { playerId: bea.id, ...times }, { playerId: ana.id, ...times }, { playerId: gone, joinedAt: joined, leftAt: joined }];
    _addReport(bea, { kind: 'voice', evidence: { name: bea.displayName, voice } });
    const { body: { players: [{ reports: [{ evidence }] }] } } = await _ask('queue').expect(200);
    expect(evidence.voice).toEqual([
      { isReporter: true, name: cem.displayName, joinedAt: joined, leftAt: left },
      { playerId: bea.id, name: bea.displayName, joinedAt: joined, leftAt: left },
      { playerId: ana.id, name: ana.displayName, ...times },
      { playerId: gone, name: null, joinedAt: joined, leftAt: joined },
    ]);
  });

  it('finds the name of a guest behind the many rooms of another', async () => {
    const other = { id: randomUUID(), displayName: 'In Many Rooms', isGuest: true };
    for (let i = 0; i < 1000; i++) _addSeat(other);
    _addSeat(gus, { name: 'Gus Now', days: 2 });
    for (const player of [gus, other]) _addReport(player);
    const { body } = await _ask('queue').expect(200);
    expect(body.players.map(({ name }) => name)).toEqual(['Gus Now', 'In Many Rooms']);
  });

  it('takes a few requests to the database, however many reports there are', async () => {
    for (let i = 0; i < 90; i++) {
      const guest = { id: randomUUID(), displayName: `Guest ${i}`, isGuest: true };
      _addReport(guest, { reporter_id: randomUUID(), reporter_is_guest: i % 2 === 0, room_id: randomUUID(), kind: 'voice', evidence: { name: guest.displayName, voice: [{ isReporter: true, joinedAt: _ago(1), leftAt: null }] } });
    }
    db.calls = [];
    const { body } = await _ask('queue').expect(200);
    expect(body.players).toHaveLength(90);
    expect(db.calls.length).toBeLessThan(12);
  });
});

describe('a case', () => {
  it('has everything about one player', async () => {
    for (const [name, days] of [['Bea Before', 3], [bea.displayName, 1]]) _addSeat(bea, { name, days });
    const removed = randomUUID();
    _addLine(bea, LINE, 'Saved now');
    for (const [lineId, text, days] of [[OTHER_LINE, 'No longer saved', 3], [LINE, 'Saved now', 1], [OTHER_LINE, 'No longer saved', 2], [removed, 'Removed', 4]]) {
      db.room_lines.push({ room_id: ROOM, generation: randomUUID(), player_id: bea.id, line_id: lineId, avatar_id: 'avatar-4', outcome: 'denied', text, recorded_at: _ago(days) });
    }
    db.removed_lines.push({ line_id: removed, user_id: bea.id, text_key: textKey('Removed'), audio_path: _clip(bea, removed), removed_at: _ago(2) });
    const closed = _addReport(bea, { created_at: _ago(5), status: 'dismissed', closed_at: _ago(4) });
    const open = _addReport(bea);
    const _restrict = (kind, days, values) => {
      const row = { id: randomUUID(), player_id: bea.id, kind, name_key: null, expires_at: null, created_at: _ago(days), lifted_at: null, ...values };
      db.player_restrictions.push(row);
      return row;
    };
    const active = [
      _restrict('voice', 1), _restrict('voice', 2, { expires_at: _ago(-5) }),
      _restrict('name', 3, { name_key: textKey('Bea Before') }), _restrict('name', 4, { name_key: 'longago' }),
    ];
    _restrict('suspended', 4, { expires_at: _ago(1) });
    _restrict('lines', 4, { lifted_at: _ago(1) });
    const deleted = randomUUID();
    _addSeat({ id: deleted, displayName: 'Deleted Moderator' });
    for (const row of [{ moderator_id: deleted, action: 'dismiss', created_at: _ago(4), detail: {} }, { moderator_id: mod.id, action: 'voice_off', created_at: _ago(2), detail: { expiresAt: active[1].expires_at } }]) {
      db.moderator_log.push({ id: randomUUID(), player_id: bea.id, note: NOTE, ...row });
    }

    const { body } = await _ask('case', { playerId: bea.id.toUpperCase() }).expect(200);
    expect(body).toEqual({
      ..._person(bea),
      ageGroup: 'adult',
      names: [bea.displayName, 'Bea Before'].map(name => ({ name, roomCode: CODE, lastSeenAt: expect.any(String) })),
      lines: [
        { lineId: LINE, text: 'Saved now', avatarId: 'avatar-3', outcome: 'given', state: 'live', audioUrl: _audioUrl(bea, LINE) },
        { lineId: OTHER_LINE, text: 'No longer saved', avatarId: 'avatar-4', outcome: 'denied', state: 'retired', audioUrl: _audioUrl(bea, OTHER_LINE) },
        { lineId: removed, text: 'Removed', avatarId: 'avatar-4', outcome: 'denied', state: 'removed', audioUrl: null },
      ],
      reports: [expect.objectContaining({ id: open.id, status: 'open' }), expect.objectContaining({ id: closed.id, status: 'dismissed', closedAt: closed.closed_at })],
      // Without the name as it was typed when no room has it anymore.
      restrictions: active.map((row, i) => ({
        id: row.id, kind: row.kind, nameKey: row.name_key, name: i === 2 ? 'Bea Before' : null, expiresAt: row.expires_at, createdAt: row.created_at,
      })),
      log: [
        { logId: expect.any(String), action: 'voice_off', note: NOTE, createdAt: expect.any(String), moderator: mod.displayName, expiresAt: active[1].expires_at },
        { logId: expect.any(String), action: 'dismiss', note: NOTE, createdAt: expect.any(String), moderator: null, expiresAt: null },
      ],
    });
  });

  it('works for a guest, and not for an ID that no record knows', async () => {
    _addReport(gus);
    const { body } = await _ask('case', { playerId: gus.id }).expect(200);
    expect(body).toMatchObject({ ..._person(gus), ageGroup: null, names: [], lines: [], restrictions: [], log: [] });
    await _ask('case', { playerId: randomUUID() }).expect(404, NOT_FOUND);
  });

  it('and the queue show an action as soon as it is answered', async () => {
    const [actioned, left] = [_addReport(bea), _addReport(bea)];
    const { logId } = await _do('suspend', bea, { days: 7, reportIds: [actioned.id] });
    const { body } = await _ask('case', { playerId: bea.id }).expect(200);
    expect(body.restrictions).toEqual([expect.objectContaining({ kind: 'suspended' })]);
    expect(body.log).toEqual([expect.objectContaining({ logId, action: 'suspend', moderator: mod.displayName, expiresAt: body.restrictions[0].expiresAt })]);
    expect(Object.fromEntries(body.reports.map(({ id, status }) => [id, status]))).toEqual({ [actioned.id]: 'actioned', [left.id]: 'open' });
    const queue = await _ask('queue').expect(200);
    expect(queue.body.players[0].reports.map(({ id }) => id)).toEqual([left.id]);
  });
});

describe('the search', () => {
  const _found = async body => (await _ask('search', body).expect(200)).body;

  it('finds accounts and guests by their whole name, or anyone by ID', async () => {
    const star = { id: randomUUID(), displayName: 'Star*', isGuest: true };
    _addSeat(gus, { name: 'Gus Now' });
    _addSeat(star);
    _addSeat({ id: randomUUID(), displayName: 'Gus Now 2', isGuest: true });
    const gusNow = { players: [{ playerId: gus.id, name: 'Gus Now', isGuest: true }] };
    expect(await _found({ name: ` ${bea.displayName.toLowerCase()} ` })).toEqual({ players: [_person(bea)] });
    expect(await _found({ name: 'gus now' })).toEqual(gusNow);
    expect(await _found({ name: 'Star*' })).toEqual({ players: [_person(star)] });
    Object.assign(db.user_profiles.find(({ id }) => id === ana.id), { display_name: 'Star*Name' });
    expect(await _found({ name: 'Star*Name' })).toEqual({ players: [{ ..._person(ana), name: 'Star*Name' }] });
    // An account under the name it had in a room, and only once when it has that name again.
    for (const name of ['Bea Before', bea.displayName]) _addSeat(bea, { name });
    for (const name of ['bea before', bea.displayName]) expect(await _found({ name })).toEqual({ players: [_person(bea)] });
    expect(await _found({ playerId: gus.id })).toEqual(gusNow);
    expect(await _found({ playerId: bea.id })).toEqual({ players: [_person(bea)] });
    for (const body of [{ name: 'Beatrix' }, { name: 'nobody' }, { playerId: randomUUID() }]) expect(await _found(body)).toEqual({ players: [] });
  });

  it('gives at most 20', async () => {
    for (let i = 0; i < 25; i++) _addSeat({ id: randomUUID(), displayName: 'Everyone', isGuest: true });
    expect((await _found({ name: 'Everyone' })).players).toHaveLength(20);
  });
});

describe('every action', () => {
  it('is in the log once, closes its reports, and tells the player neither who nor why', async () => {
    const [first, second] = [_addReport(bea), _addReport(bea)];
    await _do('voice_off', bea, { days: 7, reportIds: [first.id.toUpperCase()], note: `  ${NOTE}\0 \ud83d ` });
    const [entry] = db.moderator_log;
    expect(entry).toMatchObject({ moderator_id: mod.id, action: 'voice_off', player_id: bea.id, note: `${NOTE} \ufffd`, report_ids: [first.id] });
    expect(Math.abs(Date.parse(entry.detail.expiresAt) - Date.now() - 7 * DAY)).toBeLessThan(60_000);
    expect([first, second].map(({ status }) => status)).toEqual(['actioned', 'open']);
    await _do('dismiss', bea, { reportIds: [second.id] });
    expect(second.status).toBe('dismissed');
    expect(db.moderator_log).toHaveLength(2);
    const { body } = await _send('get', '/api/safety/me', bea).expect(200);
    expect(body.restrictions).toEqual([{ kind: 'voice', expiresAt: expect.any(Number) }]);
    for (const secret of [NOTE, mod.id, mod.displayName, cem.id]) {
      expect(JSON.stringify(body)).not.toContain(secret);
      expect(_logged()).not.toContain(secret);
    }
  });

  it('that comes too late is refused and not in the log', async () => {
    const closed = _addReport(bea, { status: 'dismissed', closed_at: _ago(1) });
    const elsewhere = _addReport(ana);
    db.room_lines.push({ player_id: gus.id, line_id: LINE, text: 'Nice try' });
    const refused = [
      ...[closed.id, elsewhere.id, randomUUID()].map(id => ['report_closed', 'suspend', bea, { reportIds: [id] }]),
      ['restriction_inactive', 'lift', bea, { restrictionId: randomUUID() }],
      ['not_possible', 'clear_age', gus],
      ['not_possible', 'remove_line', bea, { lineId: LINE }],
      ['not_possible', 'remove_line', gus, { lineId: LINE }],
    ];
    for (const [code, action, player, body] of refused) {
      const res = await _act(action, player, { days: null, ...body }).expect(409);
      expect(res.body).toEqual({ error: expect.any(String), code });
    }
    expect([db.moderator_log, db.player_restrictions, db.removed_lines]).toEqual([[], [], []]);
    await _ask('retry', { logId: randomUUID() }).expect(404, NOT_FOUND);
  });

  it('also counts for someone who is in no room', async () => {
    await policy.loadPolicies(db, [{ playerId: bea.id }]);
    await _do('lines_off', bea);
    expect(policy.canMakeLines(policy.getPolicy(bea.id))).toBe(false);
  });

  it('holds from the first moment, before memory is loaded again', async () => {
    await _fillLobby(ana, bea);
    const release = _hold('player_safety');
    const acting = _suspend(bea).then(res => res);
    await _until(() => policy.seatRefusal(policy.getPolicy(bea.id)) === 'suspended');
    release();
    expect((await acting).body.pending).toEqual([]);
  });

  it('keeps the longer of two restrictions of one kind, and lifts each on its own', async () => {
    await _fillLobby(ana, bea);
    db.failing.player_safety = DOWN;
    for (const days of [null, 1]) expect((await _act('lines_off', bea, { days }).expect(200)).body.pending).toEqual(['policy']);
    expect(policy.getPolicy(bea.id).restrictions.lines.expiresAt).toBeNull();
    delete db.failing.player_safety;
    const [long, short] = db.player_restrictions;
    await _do('lift', bea, { restrictionId: long.id });
    expect(policy.getPolicy(bea.id).restrictions.lines).toEqual({ id: short.id, expiresAt: Date.parse(short.expires_at) });
    await _do('lift', bea, { restrictionId: short.id });
    expect(policy.canMakeLines(policy.getPolicy(bea.id))).toBe(true);
  });

  it('is answered in time, however slow the others are', async () => {
    _addLine(bea, LINE, 'Nice try');
    await _playGame(ana, bea);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'Date', 'performance'] });
    global.fetch = jest.fn(() => new Promise(() => {}));
    for (const name of ['storage', 'save_game_update']) _hold(name);
    const acting = [_suspend(bea), _act('remove_line', bea, { lineId: LINE })].map(req => req.then(res => res.body.pending));
    await _until(() => db.calls.includes('storage') && db.calls.includes('save_game_update'));
    jest.advanceTimersByTime(12_000);
    expect(await Promise.all(acting)).toEqual([['voice', 'seat'], ['clip']]);
  });
});

describe('an action whose answer from the database is lost', () => {
  const _looks = () => db.calls.filter(name => name === 'moderator_log').length;

  /** Runs out the pauses between the looks at the log, but no other timer. */
  async function _answered(acting) {
    let res;
    const done = acting.then((answer) => { res = answer; });
    for (let seen = -1; !res;) {
      await new Promise(resolve => setImmediate(resolve));
      if (seen === _looks()) continue;
      seen = _looks();
      for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
      jest.advanceTimersByTime(2_000);
    }
    await done;
    return res;
  }

  /** An older action that differs from the next one only in its time. */
  async function _suspendBefore(player) {
    const { logId } = await _do('suspend', player);
    await _liftFirst(player);
    db.calls = [];
    return logId;
  }

  beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'Date', 'performance'] }));

  it('goes on as usual when it is in the log', async () => {
    const olderId = await _suspendBefore(bea);
    const report = _addReport(bea);
    await _playGame(ana, bea, cem);
    db.lost.apply_moderation = LOST;
    const { body } = await _act('suspend', bea, { days: null, reportIds: [report.id] }).expect(200);
    expect(body).toEqual({ logId: db.moderator_log.at(-1).id, pending: [] });
    expect(body.logId).not.toBe(olderId);
    expect(await bea.closed).toBe(4016);
    expect(_isBotForGood(bea)).toBe(true);
    expect(ejected).toEqual([bea.id]);
    expect(report.status).toBe('actioned');
  });

  it('goes on when the database was only slow', async () => {
    await _fillLobby(ana, bea);
    const rpc = jest.spyOn(db, 'rpc');
    db.failing.apply_moderation = LOST;
    const acting = _suspend(bea).then(res => res);
    await _until(() => _looks() === 1);
    delete db.failing.apply_moderation;
    await db.rpc(...rpc.mock.calls.find(([name]) => name === 'apply_moderation'));
    const { status, body } = await _answered(acting);
    expect([status, body]).toEqual([200, { logId: db.moderator_log[0].id, pending: [] }]);
    expect(await bea.closed).toBe(4016);
  });

  it('reaches everyone with the next try when it was saved after the last look', async () => {
    const report = _addReport(bea);
    await _playGame(ana, bea);
    const rpc = jest.spyOn(db, 'rpc');
    db.failing.apply_moderation = LOST;
    expect((await _answered(_act('suspend', bea, { days: null, reportIds: [report.id] }))).status).toBe(503);
    delete db.failing.apply_moderation;
    await db.rpc(...rpc.mock.calls.find(([name]) => name === 'apply_moderation'));
    expect(_seatOf(bea).isBot).toBe(false);
    const { body } = await _act('suspend', bea, { days: null, reportIds: [report.id] }).expect(409);
    expect(body.code).toBe('report_closed');
    expect(await bea.closed).toBe(4016);
    expect(_isBotForGood(bea)).toBe(true);
    expect(ejected).toEqual([bea.id]);
    expect(db.moderator_log).toHaveLength(1);
  });

  it('is not saved when the log does not have it, also when it has an older one like it', async () => {
    await _suspendBefore(bea);
    await _playGame(ana, bea);
    _mark(ana, bea);
    db.failing.apply_moderation = LOST;
    const { status, body } = await _answered(_suspend(bea));
    expect([status, body.code]).toEqual([503, 'safety_unavailable']);
    await _arrived(ana, bea);
    expect([ana, bea].map(player => _new(player).filter(({ type }) => type !== 'timer_tick'))).toEqual([[], []]);
    expect(policy.seatRefusal(policy.getPolicy(bea.id))).toBeNull();
    expect(_seatOf(bea).isBot).toBe(false);
    expect(db.moderator_log).toHaveLength(2);
  });

  it('still reaches everyone when the log cannot be read', async () => {
    _addLine(bea, LINE, 'Nice try');
    await _playGame(ana, bea);
    db.lost.apply_moderation = LOST;
    db.failing.moderator_log = DOWN;
    expect((await _answered(_act('remove_line', bea, { lineId: LINE }))).status).toBe(503);
    expect(db.deletedClips).toEqual([_clip(bea, LINE)]);
    expect((await _answered(_suspend(bea))).status).toBe(503);
    expect(await bea.closed).toBe(4016);
    expect(_isBotForGood(bea)).toBe(true);
    expect(ejected).toEqual([bea.id]);
  });

  it('deletes no clip of a line that is still there', async () => {
    _addLine(bea, LINE, 'Nice try');
    db.failing.apply_moderation = db.failing.moderator_log = LOST;
    expect((await _answered(_act('remove_line', bea, { lineId: LINE }))).status).toBe(503);
    expect(db.deletedClips).toEqual([]);
  });

  it('is not looked for when the database refused it', async () => {
    db.failing.apply_moderation = { message: 'canceling statement due to statement timeout', code: '57014' };
    await _suspend(bea).expect(503);
    expect(_looks()).toBe(0);
  });
});

describe('a removed name', () => {
  it('leaves a lobby at once, for the player too, who stays the same guest', async () => {
    await _fillLobby(ana, bea, gus);
    for (const player of [bea, gus]) {
      _mark(ana, player);
      await _do('remove_name', player, { name: player.displayName });
      await _arrived(ana, player);
      for (const viewer of [ana, player]) {
        expect(_new(viewer).at(-1).players.find(({ userId }) => userId === player.id).displayName).toBe(generatedName(player.id));
      }
    }
    expect(db.user_profiles.find(({ id }) => id === bea.id).display_name).toBe(generatedName(bea.id));
    expect(guests.getGuestSession(gus.token).displayName).toBe(generatedName(gus.id));
    const _registerAs = displayName => _send('post', '/api/auth/guest', null, { displayName, recoveryKey: gus.recoveryKey, ...ADULT });
    expect((await _registerAs(gus.displayName).expect(400)).body.code).toBe('text_refused');
    expect((await _registerAs('Gus Again').expect(201)).body.session.sessionId).toBe(gus.id);
  });

  it('leaves a running game, its last move and the saved game', async () => {
    const gs = await _playGame(ana, gus, bea);
    const hand = gs.hands.get(ana.id);
    const card = [...buildHalfSuitMap(VARIANT).values()].find(cards => cards.some(id => hand.has(id)) && !cards.every(id => hand.has(id))).find(id => !hand.has(id));
    await gameServer.handleAskCard(CODE, ana.id, gus.id, card);
    await _arrived(ana);
    expect(_last(ana, 'game_state').state.lastMove).toContain(gus.displayName);
    _mark(ana, gus);
    await _do('remove_name', gus, { name: gus.displayName });
    await _arrived(ana, gus);
    for (const viewer of [ana, gus]) {
      expect(_seenBy(viewer, gus).displayName).toBe(generatedName(gus.id));
      expect(_last(viewer, 'game_state').state.lastMove).toContain(generatedName(gus.id));
    }
    expect(JSON.stringify(_new(ana))).not.toContain(gus.displayName);
    await persistGameState(gs, db, Object.assign(Object.create(gs), { hostPlayerId: bea.id }));
    expect(JSON.stringify(db.rooms[0].game_state)).toContain(generatedName(gus.id));
    expect(JSON.stringify(db.rooms[0].game_state)).not.toContain(gus.displayName);
  });

  it('does not come back with a player who was away, or in a rematch', async () => {
    const gs = await _playGame(ana, gus);
    await _goAway(gus);
    gameServer._startReconnectWindow(gs, _seatOf(gus));
    await _do('remove_name', gus, { name: gus.displayName });
    await _join('game', gus);
    expect(_seatOf(gus)).toMatchObject({ displayName: generatedName(gus.id), isBot: false });

    _seatOf(gus).displayName = 'Gus Later';
    await _finish(gs);
    await _do('remove_name', gus, { name: 'Gus Later' });
    expect(_seatOf(gus).displayName).toBe(generatedName(gus.id));
    await _rematch(ana, gus);
    expect(getGame(CODE)).not.toBe(gs);
    expect(_seatOf(gus).displayName).toBe(generatedName(gus.id));
  });

  it('is off a game that comes back after a restart', async () => {
    await _playGame(ana, gus);
    await _restart(ana, gus);
    await _do('remove_name', gus, { name: gus.displayName });
    await _join('game', ana);
    await _until(() => _seatOf(gus).displayName === generatedName(gus.id));
  });

  it('is the one the moderator saw, and a newer one stays', async () => {
    const profile = db.user_profiles.find(({ id }) => id === bea.id);
    for (const suggestion of [null, 'Bea Suggested']) {
      Object.assign(profile, { display_name: 'Bea Now', nickname_suggestion: suggestion });
      await _do('remove_name', bea, { name: bea.displayName });
      expect(profile).toMatchObject({ display_name: 'Bea Now', nickname_suggestion: suggestion });
    }
    const _rename = displayName => _send('post', '/api/safety/name', bea, { displayName });
    expect((await _rename(bea.displayName).expect(400)).body.code).toBe('text_refused');
    await _rename('Bea Later').expect(200);
  });
});

describe('a removed line', () => {
  const _line = (lineId, text) => ({ text, avatarId: 'avatar-3', audioUrl: _audioUrl(bea, lineId) });

  /** A game in which bea has two lines. */
  async function _playWithLines() {
    _addLine(bea, LINE, 'Nice try');
    _addLine(bea, OTHER_LINE, 'Well played', { slot: 1 });
    const gs = await _startGame(ana, { ...bea, customTaunts: { given: [_line(LINE, 'Nice try'), _line(OTHER_LINE, 'Well played')], denied: [] } });
    for (const player of [ana, bea]) await _join('game', player);
    return gs;
  }

  it('is gone from the table, Storage and every later save', async () => {
    const gs = await _playWithLines();
    expect(_last(ana, 'game_init').players.find(({ playerId }) => playerId === bea.id).customTaunts.given).toHaveLength(2);
    await _do('remove_line', bea, { lineId: LINE.toUpperCase() });
    await _arrived(ana, bea);
    for (const viewer of [ana, bea]) expect(_seenBy(viewer, bea).customTaunts).toEqual({ given: [_line(OTHER_LINE, 'Well played')], denied: [] });
    expect(db.deletedClips).toEqual([_clip(bea, LINE)]);
    for (let i = 0; i < 40; i++) {
      gs.botDelayMs = 1000 + i;
      await persistGameState(gs, db);
    }
    const { game_state: saved, game_updates: updates, checkpoint_sequence: checkpoint } = db.rooms[0];
    expect(checkpoint).toBeGreaterThan(0);
    expect(JSON.stringify(saved)).toContain(OTHER_LINE);
    expect(JSON.stringify([saved, updates])).not.toContain(LINE);
    expect(JSON.stringify(db.moderator_log[0].detail)).not.toContain('Nice try');

    await _do('remove_line', bea, { lineId: OTHER_LINE });
    expect(_seatOf(bea)).not.toHaveProperty('customTaunts');
  });

  it('cannot be saved again', async () => {
    _addLine(bea, LINE, 'Nice try');
    await _do('remove_line', bea, { lineId: LINE });
    const { body } = await _send('post', '/api/taunts/me/given', bea, { text: 'NICE  try!', avatarId: 'avatar-3' }).expect(422);
    expect(body.code).toBe('text_refused');
  });

  it('is hidden even while Storage does not answer, and a retry deletes the clip', async () => {
    await _playWithLines();
    db.failing.storage = DOWN;
    const { body } = await _act('remove_line', bea, { lineId: LINE }).expect(200);
    expect(body.pending).toEqual(['clip']);
    await _arrived(ana);
    expect(_seenBy(ana, bea).customTaunts.given).toHaveLength(1);
    await _retry(body, ['clip']);
    delete db.failing.storage;
    await _retry(body, []);
    expect(db.deletedClips).toEqual([_clip(bea, LINE)]);
    expect(db.moderator_log).toHaveLength(1);
  });

  it('is hidden even while the game cannot be saved, and is not in the game that comes back', async () => {
    await _playWithLines();
    db.failing.save_game_update = DOWN;
    expect((await _act('remove_line', bea, { lineId: LINE }).expect(200)).body.pending).toEqual(['players']);
    expect(getGame(CODE)).toBeUndefined();
    delete db.failing.save_game_update;
    await _join('game', ana);
    expect(JSON.stringify([ana.frames, db.rooms[0].game_state])).not.toContain(LINE);
  });

  it('can be one that is only in a game or a report, or was removed before', async () => {
    db.room_lines.push({ room_id: ROOM, player_id: bea.id, line_id: LINE, text: 'Nice try' });
    _addReport(bea, { kind: 'line', subject_key: OTHER_LINE, evidence: { name: bea.displayName, line: { lineId: OTHER_LINE, text: 'Well played' } } });
    await _do('remove_line', bea, { lineId: LINE });
    await _do('remove_line', bea, { lineId: OTHER_LINE });
    expect(db.removed_lines.map(row => row.text_key)).toEqual(['Nice try', 'Well played'].map(textKey));
    db.room_lines = [];
    await _do('remove_line', bea, { lineId: LINE });
  });
});

describe('lines off', () => {
  it('hides the lines from the others, and a lift brings them back', async () => {
    const given = [{ text: 'Nice try', avatarId: 'avatar-3', audioUrl: _audioUrl(bea, LINE) }];
    await _playGame(ana, Object.assign(bea, { customTaunts: { given, denied: [] } }));
    delete bea.customTaunts;
    await _do('lines_off', bea, { days: 30 });
    await _arrived(ana);
    expect(_seenBy(ana, bea)).not.toHaveProperty('customTaunts');
    await _liftFirst(bea);
    await _arrived(ana);
    expect(_seenBy(ana, bea).customTaunts.given).toEqual(given);
  });
});

describe('voice off', () => {
  it('takes the player out of the call, and tells nobody at the table', async () => {
    await _playGame(ana, bea, cem);
    _mark(ana, cem);
    await _do('voice_off', bea, { days: 1 });
    await _arrived(ana, cem);
    expect(ejected).toEqual([bea.id]);
    expect([ana, cem].map(_new)).toEqual([[], []]);
    expect(policy.canUseVoice(policy.getPolicy(bea.id))).toBe(false);
    expect(_seatOf(bea).isBot).toBe(false);
  });

  it('is pending until Daily confirms it, and a retry after a lift leaves the player in the call', async () => {
    await _playGame(ana, bea);
    isDailyDown = true;
    const { body } = await _act('voice_off', bea, { days: null }).expect(200);
    expect(body.pending).toEqual(['voice']);
    isDailyDown = false;
    await _retry(body, []);
    expect(ejected).toEqual([bea.id]);
    await _liftFirst(bea);
    await _retry(body, []);
    expect(ejected).toEqual([bea.id]);
  });

  it('leaves a player alone who may talk again before Daily answers', async () => {
    await _playGame(ana, bea);
    isDailyDown = true;
    const { body } = await _act('voice_off', bea, { days: 1 }).expect(200);
    isDailyDown = false;
    await _liftFirst(bea);
    await _retry(body, []);
    expect(ejected).toEqual([]);
  });

  it.each(['the last human left it', 'it could not be saved'])('stays pending after the game is gone because %s', async (why) => {
    await _playGame(ana, bea);
    isDailyDown = true;
    if (why === 'it could not be saved') db.failing.save_game_update = DOWN;
    else {
      ana.ws.send(JSON.stringify({ type: 'abandon_game' }));
      await _until(() => _isBotForGood(ana));
    }
    const { body } = await _suspend(bea).expect(200);
    expect(body.pending).toContain('voice');
    expect(getGame(CODE)).toBeUndefined();
    await _retry(body, ['voice']);
    expect(ejected).toEqual([]);
    isDailyDown = false;
    await _retry(body, []);
    expect(ejected).toEqual([bea.id]);
    await _retry(body, []);
    expect(ejected).toEqual([bea.id]);
  });
});

describe('a suspension in a lobby', () => {
  it('closes the socket, frees the seat, and says nothing to the others', async () => {
    await _fillLobby(ana, bea, cem);
    _mark(ana);
    await _do('suspend', bea, { days: 7 });
    expect(await bea.closed).toBe(4016);
    expect(_last(bea, 'error')).toMatchObject({ code: 'suspended', until: expect.any(Number) });
    await _arrived(ana);
    expect(_new(ana)).toEqual([expect.objectContaining({ type: 'room_players' })]);
    expect(_seatedIn(_rosterOf(ana))).toEqual([ana.id, cem.id]);
    expect(JSON.stringify(_new(ana))).not.toMatch(/suspend/i);
    _open('room', bea);
    expect(await bea.closed).toBe(4016);
  });

  it('works for the host, and for a player who is away', async () => {
    await _fillLobby(ana, bea, cem);
    await _do('suspend', ana);
    expect(await ana.closed).toBe(4016);
    await _arrived(bea);
    expect(_seatedIn(_rosterOf(bea))).toEqual([bea.id, cem.id]);
    cem.ws.terminate();
    await _until(() => _rosterOf(bea).reconnecting.length === 1);
    await _do('suspend', cem);
    await _arrived(bea);
    expect(_seatedIn(_rosterOf(bea))).toEqual([bea.id]);
  });

  it('frees the seat also while everyone is away', async () => {
    await _fillLobby(ana, bea);
    for (const { ws } of [ana, bea]) ws.terminate();
    await _until(() => !lobby.roomClients.size);
    expect(lobby.seatedPlayers(CODE).size).toBe(2);
    await _do('suspend', bea);
    expect([...lobby.seatedPlayers(CODE).keys()]).toEqual([ana.id]);
    await _join('room', ana);
    expect(_seatedIn(_rosterOf(ana))).toEqual([ana.id]);
  });
});

describe('a suspension in a game', () => {
  it('looks to the others as if the player had left', async () => {
    async function _framesWhen(goes) {
      const gs = await _startGame(ana, bea, cem);
      for (const player of [ana, bea, cem]) await _join('game', player, { updates: 'delta-v1' });
      await _arrived(ana, cem);
      _mark(ana, cem);
      await goes();
      await _until(() => _isBotForGood(bea, gs));
      await _settled();
      const frames = [ana, cem].map(_new);
      await _goAway(ana, cem);
      _stopGame();
      db.rooms = [];
      return frames;
    }
    const left = await _framesWhen(() => bea.ws.send(JSON.stringify({ type: 'abandon_game' })));
    expect(left[0]).toEqual([{ type: 'game_delta', players: [{ playerId: bea.id, isBot: true }] }]);
    expect(await _framesWhen(() => _do('suspend', bea))).toEqual(left);
    expect(await bea.closed).toBe(4016);
  });

  it('of the player whose turn it is leaves that turn to a bot, once', async () => {
    const gs = await _playGame(ana, bea, cem);
    gs.currentTurnPlayerId = bea.id;
    gs.botDelayMs = 20;
    gameServer.scheduleTurnTimerIfNeeded(gs);
    await _do('suspend', bea);
    expect(await bea.closed).toBe(4016);
    expect(_isBotForGood(bea)).toBe(true);
    await _until(() => gs.moveHistory.length);
    await _settled();
    expect(gs.moveHistory).toHaveLength(1);
    expect(gs.status).toBe('active');
    expect(ejected).toEqual([bea.id]);
  });

  it('of the host gives the game another host', async () => {
    const gs = await _playGame(ana, bea, cem);
    await _do('suspend', ana);
    expect(_isBotForGood(ana)).toBe(true);
    expect([bea.id, cem.id]).toContain(gs.hostPlayerId);
    expect(db.rooms[0].status).toBe('in_progress');
  });

  it('of the last human ends the game as leaving does, and takes them out of the call too', async () => {
    const gs = await _playGame(ana, bea);
    await _do('suspend', bea);
    expect(gs.status).toBe('active');
    await _do('suspend', ana);
    expect(await ana.closed).toBe(4016);
    expect(getGame(CODE)).toBeUndefined();
    expect([gs.status, db.rooms[0].status]).toEqual(['abandoned', 'abandoned']);
    expect(ejected).toEqual([bea.id, ana.id]);
  });

  it('of someone who is away gives their seat to the bot for good', async () => {
    const gs = await _playGame(ana, bea, cem, gus);
    await _goAway(bea, cem, gus);
    gameServer._startReconnectWindow(gs, _seatOf(cem));
    Object.assign(_seatOf(gus), { isBot: true, botReplacedAt: Date.now() });
    for (const player of [bea, cem, gus]) {
      await _do('suspend', player);
      expect(_isBotForGood(player)).toBe(true);
    }
    await _arrived(ana);
    expect(ana.frames.filter(({ type }) => type === 'reconnect_expired')).toEqual([{ type: 'reconnect_expired', playerId: cem.id }]);
    _open('game', bea);
    expect(await bea.closed).toBe(4016);
  });

  it('of someone who had left already changes nothing in the game', async () => {
    const gs = await _playGame(ana, bea);
    bea.ws.send(JSON.stringify({ type: 'abandon_game' }));
    await _until(() => _isBotForGood(bea));
    const seat = _seatOf(bea);
    gs.moveHistory.push({ type: 'ask' });
    await _do('suspend', bea);
    expect(_seatOf(bea)).toBe(seat);
    expect(gs.status).toBe('active');
  });

  it('of someone whose turn a bot plays for now does not make the bot play twice', async () => {
    const gs = await _playGame(ana, bea);
    gs.botDelayMs = 30;
    gs.currentTurnPlayerId = bea.id;
    await _goAway(bea);
    gameServer._startReconnectWindow(gs, _seatOf(bea));
    await _do('suspend', bea);
    await _until(() => gs.moveHistory.length);
    await _settled();
    expect(gs.moveHistory).toHaveLength(1);
  });

  it('that is over keeps the player out of the rematch', async () => {
    const gs = await _playGame(ana, bea, cem);
    await _finish(gs);
    await _do('suspend', bea);
    expect(await bea.closed).toBe(4016);
    expect(getGame(CODE)).toBe(gs);
    await _rematch(ana, cem);
    expect(getGame(CODE)).not.toBe(gs);
    expect(_seatOf(bea)).toBeUndefined();
  });

  it('that is over gives the start of the rematch to another player', async () => {
    const gs = await _playGame(ana, bea, cem);
    await _finish(gs);
    for (const { id, ws } of [ana, bea, cem]) await gameServer.handleRematchVote(CODE, id, true, ws);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'Date', 'performance'] });
    await _do('suspend', ana);
    jest.advanceTimersByTime(10_000);
    expect(rematches.getVoteSummary(CODE).hostPlayerId).not.toBe(ana.id);
  });

  it('that is over leaves memory once nobody reads the results', async () => {
    const gs = await _playGame(ana);
    await _finish(gs);
    gs.rematchWindow.approvedVotes = {};
    await _do('suspend', ana);
    expect(await ana.closed).toBe(4016);
    expect(getGame(CODE)).toBeUndefined();
  });

  it.each([['its host', ana], ['another player', bea]])('reaches %s in a rematch that is being dealt', async (_who, player) => {
    const gs = await _playGame(ana, bea, cem);
    await _finish(gs);
    const release = _hold('save_game_update');
    db.calls = [];
    const starting = _rematch(ana, cem);
    await _until(() => db.calls.includes('save_game_update'));
    _mark(player);
    await _do('suspend', player);
    expect(await player.closed).toBe(4016);
    release();
    await starting;
    expect(getGame(CODE)).not.toBe(gs);
    await _until(() => _isBotForGood(player));
    expect(_new(player).filter(({ type }) => type === 'game_init')).toEqual([]);
    expect(getGame(CODE).status).toBe('active');
    expect(getGame(CODE).hostPlayerId).not.toBe(player.id);
  });

  it('reaches a game that a lobby is dealing', async () => {
    await _fillLobby(ana, bea);
    const release = _hold('save_game_update');
    ana.ws.send(JSON.stringify({ type: 'start_game' }));
    await _until(() => db.calls.includes('save_game_update'));
    await _do('suspend', bea);
    expect(await bea.closed).toBe(4016);
    release();
    await _until(() => getGame(CODE) && _isBotForGood(bea));
    await _join('game', ana);
    expect(getGame(CODE).status).toBe('active');
  });

  it('reaches a game that a restart took out of memory, and the first to come back plays on', async () => {
    await _playGame(ana, bea, cem);
    await _restart(ana, bea, cem);
    await _do('suspend', bea);
    await _join('game', cem);
    await _until(() => _isBotForGood(bea));
    expect(getGame(CODE).status).toBe('active');
    expect(getConnection(CODE, cem.id)).toBeDefined();
    await _join('game', ana);
  });

  it('reaches a game that is being restored', async () => {
    await _playGame(ana, bea);
    await _restart(ana, bea);
    const release = _hold('save_game_update');
    db.calls = [];
    _open('game', ana);
    await _until(() => db.calls.includes('save_game_update'));
    await _do('suspend', bea);
    release();
    await _until(() => getGame(CODE) && _isBotForGood(bea));
    expect(getGame(CODE).status).toBe('active');
  });

  it('of the last human ends a game that is being restored, also when their name is removed', async () => {
    await _playGame(ana);
    await _restart(ana);
    const logged = jest.spyOn(console, 'error');
    const release = _hold('save_game_update');
    db.calls = [];
    _open('game', ana);
    await _until(() => db.calls.includes('save_game_update'));
    await _do('remove_name', ana, { name: ana.displayName });
    await _do('suspend', ana);
    release();
    await _until(() => db.rooms[0].status === 'abandoned');
    await _settled();
    expect(getGame(CODE)).toBeUndefined();
    expect(logged).not.toHaveBeenCalled();
  });

  it('ends with a lift, which opens a new room but not the old seat, also when it is tried again', async () => {
    await _playGame(ana, bea);
    const suspension = await _do('suspend', bea);
    await _liftFirst(bea);
    _open('game', bea);
    expect(await bea.closed).toBe(4014);
    db.rooms.push({ ...db.rooms[0], id: randomUUID(), code: 'NEWONE', status: 'waiting', host_user_id: bea.id });
    await _join('room', bea, { code: 'NEWONE' });
    await _retry(suspension, []);
    await _arrived(bea);
    expect(bea.ws.readyState).toBe(WebSocket.OPEN);
    expect(ejected).toEqual([bea.id]);
  });

  it('goes on when a step fails, and names the steps that did', async () => {
    await _playGame(ana, bea, cem);
    db.failing.player_safety = DOWN;
    isDailyDown = true;
    const { body } = await _suspend(bea).expect(200);
    expect(body.pending).toEqual(['policy', 'voice']);
    expect(await bea.closed).toBe(4016);
    expect(_isBotForGood(bea)).toBe(true);
    // Nobody can know now whether the suspension still counts.
    isDailyDown = false;
    await _retry(body, ['policy', 'voice', 'seat']);
    expect(ejected).toEqual([]);
    delete db.failing.player_safety;
    await _retry(body, []);
    expect(ejected).toEqual([bea.id]);
  });

  it('holds when the game cannot be saved, and takes the seat when the game comes back', async () => {
    await _playGame(ana, bea);
    db.failing.save_game_update = DOWN;
    const { body } = await _suspend(bea).expect(200);
    expect(body.pending).toEqual(['seat']);
    expect(await bea.closed).toBe(4016);
    expect(await ana.closed).toBe(1011);
    expect(getGame(CODE)).toBeUndefined();
    delete db.failing.save_game_update;
    await _join('game', ana);
    await _until(() => _isBotForGood(bea));
    await _retry(body, []);
    // Without the suspension only the saved game can tell.
    await _liftFirst(bea);
    await _restart(ana);
    await _join('game', ana);
    expect(_isBotForGood(bea)).toBe(true);
  });
});

describe('a cleared age', () => {
  it('asks again in a lobby and keeps the seat', async () => {
    await _fillLobby(ana, bea);
    await _do('clear_age', bea);
    expect(await bea.closed).toBe(4015);
    expect(_last(bea, 'error')).toMatchObject({ code: 'rules_required' });
    await _until(() => _rosterOf(ana).reconnecting.length === 1);
    expect(_rosterOf(ana).reconnecting[0]).toMatchObject({ userId: bea.id, displayName: generatedName(bea.id) });
  });

  it('lets a running game finish, without voice or the typed name', async () => {
    await _playGame(ana, bea);
    const cleared = await _do('clear_age', bea);
    await _arrived(ana, bea);
    expect(bea.ws.readyState).toBe(WebSocket.OPEN);
    expect(_seatOf(bea).isBot).toBe(false);
    expect(ejected).toEqual([bea.id]);
    expect(_seenBy(ana, bea).displayName).toBe(generatedName(bea.id));
    // They answered again since.
    Object.assign(db.safety[bea.id], ADULT);
    await _retry(cleared, []);
    expect(ejected).toEqual([bea.id]);
  });
});

describe('without a moderator', () => {
  const _answerUnder13 = {
    guest: () => _send('post', '/api/auth/guest', null, { displayName: gus.displayName, recoveryKey: gus.recoveryKey, ...UNDER_13 }).expect(403),
    account: () => _send('post', '/api/safety/agree', bea, UNDER_13).expect(200),
  };

  it.each(['guest', 'account'])('an answer under 13 frees the seat of a %s in a lobby', async (kind) => {
    const player = kind === 'guest' ? gus : bea;
    await _fillLobby(ana, player);
    await _answerUnder13[kind]();
    expect(await player.closed).toBe(4015);
    await _arrived(ana);
    expect(_seatedIn(_rosterOf(ana))).toEqual([ana.id]);
  });

  it.each(['guest', 'account'])('an answer under 13 gives the seat of a %s in a game to a bot', async (kind) => {
    const player = kind === 'guest' ? gus : bea;
    await _playGame(ana, player);
    await _answerUnder13[kind]();
    expect(await player.closed).toBe(4015);
    await _until(() => _isBotForGood(player));
    expect(ejected).toEqual(kind === 'guest' ? [] : [bea.id]);
  });

  it.each([['a lobby', _fillLobby], ['a game', _playGame]])('a sign-in brings the suspension of the guest to the account in %s', async (_name, seat) => {
    await _do('suspend', gus);
    await seat(ana, bea);
    await _send('post', '/api/safety/merge-guest', bea, { guestRecoveryKey: gus.recoveryKey }).expect(200);
    expect(await bea.closed).toBe(4016);
    if (seat === _playGame) await _until(() => _isBotForGood(bea));
    expect(ejected).toEqual(seat === _playGame ? [bea.id] : []);
  });

  it('a sign-in brings the removed name of the guest to the account in a lobby', async () => {
    await _do('remove_name', gus, { name: bea.displayName });
    await _fillLobby(ana, bea);
    await _send('post', '/api/safety/merge-guest', bea, { guestRecoveryKey: gus.recoveryKey }).expect(200);
    await _arrived(ana, bea);
    for (const viewer of [ana, bea]) {
      expect(_rosterOf(viewer).players.find(({ userId }) => userId === bea.id).displayName).toBe(generatedName(bea.id));
    }
  });

  it.each(['before', 'after'])('a sign-in brings the removed name of the guest to a game, also to the saved one, when an ordinary load comes %s it', async (when) => {
    await _do('remove_name', gus, { name: bea.displayName });
    const gs = await _playGame(ana, bea);
    if (when === 'before') {
      // As if the merge had been saved, and a load had seen it, before this request.
      db.rpc('merge_guest_safety', { p_guest_id: gus.id, p_account_id: bea.id });
      await policy.loadPolicies(db, [{ playerId: bea.id }]);
    }
    await _send('post', '/api/safety/merge-guest', bea, { guestRecoveryKey: gus.recoveryKey }).expect(200);
    await _until(() => _seatOf(bea).displayName === generatedName(bea.id));
    await _arrived(ana, bea);
    for (const viewer of [ana, bea]) expect(_seenBy(viewer, bea).displayName).toBe(generatedName(bea.id));
    await persistGameState(gs, db, Object.assign(Object.create(gs), { hostPlayerId: bea.id }));
    expect(JSON.stringify(db.rooms[0].game_state)).not.toContain(bea.displayName);
  });

  it('a sign-in brings voice off to an account in a call', async () => {
    await _do('voice_off', gus);
    await _playGame(ana, bea);
    await _send('post', '/api/safety/merge-guest', bea, { guestRecoveryKey: gus.recoveryKey }).expect(200);
    expect(ejected).toEqual([bea.id]);
    expect(_seatOf(bea).isBot).toBe(false);
  });
});
