'use strict';

// Every test gets an address of its own, because reports are limited by address.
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
const { _clearAll, getGame } = require('../game/gameStore');
const policy = require('../safety/policy');
const { RULES_VERSION } = require('../safety/rules');
const { textKey } = require('../safety/textRules');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');
const { safetyDatabase } = require('./helpers/safetyDatabase');

const CODE = 'REPORT';
const ROOM = '99999999-9999-4999-8999-999999999999';
const LINE = 'aaaaaaaa-1111-4111-8111-111111111111';
const NEWER_LINE = 'bbbbbbbb-1111-4111-8111-111111111111';
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const TEEN = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION };
const NOTE = 'They kept on shouting';
const RECEIVED = { received: true };
const NOT_FOUND = { error: 'Not found' };
const bea = { id: '22222222-2222-4222-8222-222222222222', token: 'token-of-bea', displayName: 'Beatrix Typed' };
const cem = { id: '33333333-3333-4333-8333-333333333333', token: 'token-of-cem', displayName: 'Cemal Typed' };

const server = http.createServer(app);
let port, db, ana, address, sockets;
let tests = 0;

const _ago = hours => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

function _guest(displayName, answer = ADULT) {
  // The ID comes from this key, and a player keeps their count of reports from test to test.
  const recoveryKey = `recovery-key-of-${displayName}-on-the-device-of-test-${tests}`;
  const { token, session } = guests.createGuestSession(displayName, null, recoveryKey, { ...answer, answeredAt: Date.now() });
  return { id: session.sessionId, token, displayName, isGuest: true };
}

function _post(path, player, body, from = address) {
  return request(server).post(`/api/safety/${path}`).set('Authorization', `Bearer ${player.token}`).set('X-Forwarded-For', from).send(body);
}

const _report = (player, body, from) => _post('reports', player, { kind: 'other', reason: 'harassment', roomCode: CODE, ...body }, from);
const _lines = (player, body) => _post('lines', player, { playerId: bea.id, roomCode: CODE, ...body });

/** Everyone here was in this room, and none of them is now. */
function _met(players, { roomId = ROOM, roomCode = CODE, hours = 1 } = {}) {
  for (const { id, displayName, isGuest = false } of players) {
    db.room_players.push({ room_id: roomId, room_code: roomCode, player_id: id, is_guest: isGuest, display_name: displayName, last_seen_at: _ago(hours) });
  }
}

function _played(lineId, text, { hours = 1, ...values } = {}) {
  db.room_lines.push({
    room_id: ROOM, generation: randomUUID(), player_id: bea.id, line_id: lineId, avatar_id: 'avatar-3', outcome: 'given', text, recorded_at: _ago(hours), ...values,
  });
}

async function _until(probe) {
  const deadline = Date.now() + 2000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function _join(player) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/room/${CODE}?token=${player.token}`);
  sockets.push(ws);
  player.ws = ws;
  player.frames = [];
  ws.on('message', data => player.frames.push(JSON.parse(data)));
  await _until(() => player.frames.some(({ type }) => type === 'room_players'));
}

/** A lobby with these players, the first of whom is the host. */
async function _fillLobby(host, ...others) {
  db.rooms.push({
    id: ROOM, code: CODE, status: 'waiting', player_count: 6, is_matchmaking: false, host_user_id: host.id, host_guest_id: null,
  });
  for (const player of [host, ...others]) await _join(player);
}

async function _startGame(...people) {
  db.rooms.push({ id: ROOM, code: CODE, status: 'starting', player_count: 6, is_matchmaking: false, host_user_id: people[0].id, host_guest_id: null });
  const seats = people.map(({ id, displayName, isGuest = false }, seatIndex) => ({
    seatIndex, playerId: id, displayName, avatarId: null, teamId: 1 + seatIndex % 2, isBot: false, isGuest,
  }));
  await gameServer.startGame({
    roomCode: CODE, roomId: ROOM, generation: randomUUID(), variant: 'remove_7s', playerCount: 6, hostPlayerId: people[0].id,
    seats: [...seats, ...fillWithBots(6, new Map(seats.map(seat => [seat.seatIndex, seat])))],
  }, db);
}

function _stopGame() {
  if (!getGame(CODE)) return;
  gameServer._cancelAskHandoff(getGame(CODE));
  gameServer.cancelTurnTimer(CODE);
  gameServer.cancelBotTimer(CODE);
  _clearAll();
}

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
  for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
  policy._setTestDefault(null);
  policy.dropIdlePolicies(new Set());
  db = safetyDatabase({ [bea.token]: bea.id, [cem.token]: cem.id });
  db.safety = { [bea.id]: { ...ADULT }, [cem.id]: { ...ADULT } };
  db.user_profiles = [bea, cem].map(({ id, displayName }) => ({ id, display_name: displayName }));
  _setSupabaseClient(db);
  address = `10.0.0.${++tests}`;
  ana = _guest('Ana Typed');
  sockets = [];
});

afterEach(async () => {
  for (const ws of sockets) ws.terminate();
  await _until(() => !lobby.roomClients.size);
  _stopGame();
  lobby._resetRoomState();
  guests._clearStore();
  _setSupabaseClient(null);
  jest.restoreAllMocks();
});

describe('a report', () => {
  beforeEach(() => _met([ana, bea, cem]));

  it('is saved for the player of the token, with evidence from the server alone', async () => {
    await _report(ana, {
      playerId: bea.id.toUpperCase(), roomCode: CODE.toLowerCase(), note: `  ${NOTE}  `, reporterId: cem.id, reporter: cem.id, userId: cem.id,
      reporterIsGuest: false, name: 'Claimed', roomId: randomUUID(), subjectKey: 'claimed', evidence: { name: 'Claimed', line: { text: 'Claimed' } },
    }).expect(201, RECEIVED);
    expect(db.player_reports).toEqual([{
      reporterId: ana.id, reporterIsGuest: true, reportedId: bea.id, reportedIsGuest: false, kind: 'other', reason: 'harassment', note: NOTE,
      roomId: ROOM, roomCode: CODE, subjectKey: ROOM, evidence: { name: bea.displayName },
    }]);
  });

  it('of a name holds the one from that room, not the one of today', async () => {
    db.user_profiles[0].display_name = 'Somebody Else';
    await _report(cem, { playerId: ana.id, kind: 'name' }).expect(201);
    await _report(ana, { playerId: bea.id, kind: 'name' }).expect(201);
    expect(db.player_reports.map(({ reportedIsGuest, subjectKey, evidence }) => ({ reportedIsGuest, subjectKey, evidence }))).toEqual([
      { reportedIsGuest: true, subjectKey: textKey(ana.displayName), evidence: { name: ana.displayName } },
      { reportedIsGuest: false, subjectKey: textKey(bea.displayName), evidence: { name: bea.displayName } },
    ]);
  });

  it('of a line holds the line as that game loaded it, also from the game before a rematch', async () => {
    _played(LINE, 'Nice try', { hours: 2, outcome: 'denied' });
    _played(NEWER_LINE, 'Better luck next time');
    await _report(ana, { playerId: bea.id, kind: 'line', lineId: LINE.toUpperCase() }).expect(201, RECEIVED);
    expect(db.player_reports[0]).toMatchObject({
      subjectKey: LINE,
      evidence: { name: bea.displayName, line: {
        lineId: LINE, text: 'Nice try', avatarId: 'avatar-3', outcome: 'denied', audioUrl: `https://media.example/custom-taunts/${bea.id}/${LINE}.wav`,
      } },
    });
  });

  it('of a line is refused when that player did not have it in that room', async () => {
    const elsewhere = randomUUID();
    _met([ana, bea], { roomId: elsewhere, roomCode: 'OTHER1' });
    _played(LINE, 'Nice try', { player_id: cem.id });
    _played(NEWER_LINE, 'Nice try', { room_id: elsewhere });
    for (const lineId of [LINE, NEWER_LINE, 'not-an-id', undefined]) {
      const { body } = await _report(ana, { playerId: bea.id, kind: 'line', lineId }).expect(400);
      expect(body).toEqual({ error: expect.any(String), code: 'line_unknown' });
    }
    expect(db.player_reports).toEqual([]);
  });

  it('of voice holds who was in the call and when, and the reporter without their ID', async () => {
    const times = { joined_at: _ago(2), left_at: _ago(1) };
    db.room_voice_sessions.push(
      { session_id: randomUUID(), room_id: ROOM, player_id: bea.id, joined_at: _ago(1), left_at: null },
      { session_id: randomUUID(), room_id: ROOM, player_id: cem.id, ...times },
      { session_id: randomUUID(), room_id: randomUUID(), player_id: bea.id, ...times },
    );
    await _report(cem, { playerId: bea.id, kind: 'voice' }).expect(201);
    const [{ subjectKey, evidence }] = db.player_reports;
    expect(subjectKey).toBe(ROOM);
    expect(evidence).toEqual({ name: bea.displayName, voice: [
      { isReporter: true, joinedAt: times.joined_at, leftAt: times.left_at },
      { playerId: bea.id, joinedAt: expect.any(String), leftAt: null },
    ] });
    expect(JSON.stringify(evidence)).not.toContain(cem.id);
  });

  it('of voice and one of something else in the same room are two', async () => {
    for (const kind of ['voice', 'other']) await _report(ana, { playerId: bea.id, kind }).expect(201);
    expect(db.player_reports.map(({ kind, subjectKey }) => [kind, subjectKey])).toEqual([['voice', ROOM], ['other', ROOM]]);
  });

  it('that was sent before answers the same and adds nothing', async () => {
    const first = await _report(ana, { playerId: bea.id });
    const second = await _report(ana, { playerId: bea.id, reason: 'hate', note: NOTE });
    expect([first.status, first.body]).toEqual([201, RECEIVED]);
    expect([second.status, second.body]).toEqual([201, RECEIVED]);
    expect(db.player_reports).toHaveLength(1);
  });

  it('sent twice at once is saved once', async () => {
    const answers = await Promise.all([1, 2].map(() => _report(ana, { playerId: bea.id })));
    expect(answers.map(({ status, body }) => [status, body])).toEqual([[201, RECEIVED], [201, RECEIVED]]);
    expect(db.player_reports).toHaveLength(1);
  });

  it('gets the answer of an unknown player when the two did not share that room', async () => {
    const stranger = _guest('Stranger');
    _met([ana, bea], { roomId: randomUUID(), roomCode: 'LONGGO', hours: 31 * 24 });
    const bodies = [
      { playerId: bea.id, roomCode: 'OTHER1' }, { playerId: bea.id, roomCode: 'LONGGO' }, { playerId: bea.id, roomCode: undefined }, { playerId: bea.id, roomCode: { eq: CODE } },
      { playerId: randomUUID() }, { playerId: 'not-an-id' }, { playerId: ana.id }, { playerId: stranger.id }, {},
    ];
    for (const body of bodies) await _report(ana, body).expect(404, NOT_FOUND);
    await _report(stranger, { playerId: bea.id, kind: 'line', lineId: LINE }).expect(404, NOT_FOUND);
    expect(db.player_reports).toEqual([]);
  });

  it('needs a kind, a reason and at most 500 characters of note', async () => {
    for (const body of [{ kind: 'avatar' }, { kind: undefined }, { reason: 'boring' }, { reason: undefined }, { note: 'x'.repeat(501) }, { note: { text: NOTE } }]) {
      const res = await _report(ana, { playerId: bea.id, ...body }).expect(400);
      expect(res.body).toEqual({ error: 'Validation failed', details: [expect.any(String)] });
    }
    await _report(ana, { playerId: bea.id, note: '猫'.repeat(500) }).expect(201);
    await _report(ana, { playerId: cem.id, note: 'First line\nsecond\0 line \ud83d' }).expect(201);
    expect(db.player_reports.map(({ note }) => note)).toEqual(['猫'.repeat(500), 'First line\nsecond line \ufffd']);
  });

  it('works without an answer, for a teen, and for a restricted or suspended player', async () => {
    const teen = _guest('Tess', TEEN);
    const silent = _guest('Silent', { ageGroup: null, rulesVersion: null });
    _met([teen, silent]);
    db.safety[cem.id] = { ...ADULT, restrictions: ['voice', 'lines', 'suspended'].map(kind => ({ id: kind, kind, expiresAt: null })) };
    for (const player of [teen, silent, cem]) await _report(player, { playerId: bea.id }).expect(201, RECEIVED);
    expect(db.player_reports.map(({ reporterId }) => reporterId)).toEqual([teen.id, silent.id, cem.id]);
  });

  it('sends the alert, neither waits for it nor fails with it', async () => {
    const env = { RESEND_API_KEY: 're_test', SAFETY_ALERT_FROM: 'alerts@example.org', FRONTEND_URL: 'https://cards.example.org' };
    jest.replaceProperty(process, 'env', { ...process.env, ...env });
    let refuse;
    jest.spyOn(global, 'fetch').mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await _report(ana, { playerId: bea.id }).expect(201, RECEIVED);
    await _until(() => refuse);
    expect(db.alertErrors).toEqual([]);
    refuse(new Error('Resend is down'));
    await _until(() => db.alertErrors.length);
    expect(db.alertErrors).toEqual(['Resend is down']);
    expect(db.player_reports).toHaveLength(1);
  });

  it('needs a session', async () => {
    await _report({ token: 'nobody' }, { playerId: bea.id }).expect(401);
  });
});

describe.each([['a lobby', _fillLobby], ['a running game', _startGame]])('in %s, before anything about it is saved', (_name, seat) => {
  it('two players can report each other', async () => {
    await seat(bea, ana);
    db.room_players = [];
    await _report(ana, { playerId: bea.id, kind: 'name' }).expect(201);
    await _report(bea, { playerId: ana.id }).expect(201);
    const room = { roomId: ROOM, roomCode: CODE };
    expect(db.player_reports).toMatchObject([
      { ...room, reporterIsGuest: true, reportedIsGuest: false, subjectKey: textKey(bea.displayName), evidence: { name: bea.displayName } },
      { ...room, reporterIsGuest: false, reportedIsGuest: true, subjectKey: ROOM, evidence: { name: ana.displayName } },
    ]);
    await _lines(ana).expect(200, { lines: [] });
  });
});

describe('a name reported from a profile', () => {
  it('needs no room, and is looked up again', async () => {
    const teen = _guest('Tess', TEEN);
    await _report(teen, { username: bea.displayName.toLowerCase(), kind: 'name', roomCode: undefined }).expect(201, RECEIVED);
    expect(db.player_reports).toEqual([{
      reporterId: teen.id, reporterIsGuest: true, reportedId: bea.id, reportedIsGuest: false, kind: 'name', reason: 'harassment', note: null,
      roomId: null, roomCode: null, subjectKey: textKey(bea.displayName), evidence: { name: bea.displayName },
    }]);
  });

  it('is refused for nobody, for two accounts, for the reporter, and for anything but the name', async () => {
    _met([ana, bea]);
    for (const username of ['Nobody', cem.displayName, '', 7, undefined]) await _report(cem, { username, kind: 'name' }).expect(404, NOT_FOUND);
    for (const kind of ['line', 'voice', 'other']) await _report(ana, { username: bea.displayName, kind }).expect(404, NOT_FOUND);
    db.user_profiles.push({ id: randomUUID(), display_name: bea.displayName });
    await _report(ana, { username: bea.displayName, kind: 'name' }).expect(404, NOT_FOUND);
    expect(db.player_reports).toEqual([]);
  });
});

describe('nobody else learns about a report', () => {
  it('when a guest reports after leaving the room, the player at the table gets no frame', async () => {
    await _fillLobby(bea, ana);
    ana.ws.send(JSON.stringify({ type: 'leave' }));
    await _until(() => !lobby.roomClients.get(CODE).has(ana.id));
    await _until(() => bea.frames.at(-1).type === 'room_players' && bea.frames.at(-1).players.length === 1);
    const before = bea.frames.length;
    await _report(ana, { playerId: bea.id, note: NOTE }).expect(201);
    const pong = once(bea.ws, 'pong');
    bea.ws.ping();
    await pong;
    expect(db.player_reports).toHaveLength(1);
    expect(bea.frames.slice(before).filter(({ type }) => type !== 'heartbeat')).toEqual([]);
  });

  it('and no log line holds the reporter, the note or a name, also when it cannot be saved', async () => {
    _met([ana, bea]);
    await _report(ana, { playerId: bea.id, note: NOTE }).expect(201);
    db.failing.submit_player_report = {
      code: '23514', message: 'new row violates check constraint', details: `Failing row contains (${ana.id}, ${NOTE}, ${bea.displayName}).`,
    };
    const { body } = await _report(ana, { playerId: bea.id, kind: 'name', note: NOTE }).expect(503);
    expect(body.code).toBe('safety_unavailable');
    const logged = JSON.stringify([console.log, console.warn, console.error].map(({ mock }) => mock.calls));
    expect(logged).toContain('23514');
    for (const secret of [ana.id, ana.token, ana.displayName, bea.id, bea.displayName, NOTE]) expect(logged).not.toContain(secret);
  });
});

describe('the limits', () => {
  const TOO_MANY = { error: expect.any(String), code: 'report_limit' };
  const _refused = (player, from) => _report(player, { playerId: randomUUID() }, from).expect(404);

  /** A report of another line each time, because a repeat does not count. */
  function _saved(player, from) {
    const lineId = randomUUID();
    _played(lineId, 'Nice try');
    return _report(player, { playerId: bea.id, kind: 'line', lineId }, from).expect(201);
  }

  /** Everything in an answer that can differ, without its time. */
  function _answer({ status, body, headers: { date, 'ratelimit-reset': reset, ...headers } }) {
    return { status, body, headers };
  }

  beforeEach(() => _met([ana, bea, cem]));

  it('stop the eleventh report of a player', async () => {
    for (let i = 0; i < 10; i++) await _saved(ana);
    expect((await _report(ana, { playerId: cem.id }).expect(429)).body).toEqual(TOO_MANY);
    await _saved(cem);
  });

  it('leave ten reports after ten that were refused', async () => {
    for (let i = 0; i < 4; i++) await _report(ana, { playerId: bea.id, kind: 'line', lineId: LINE }).expect(400);
    for (let i = 0; i < 3; i++) await _refused(ana);
    db.failing.room_players = new Error('room_players is down');
    for (let i = 0; i < 3; i++) await _report(ana, { playerId: bea.id }).expect(503);
    db.failing = {};
    for (let i = 0; i < 10; i++) await _saved(ana);
    await _report(ana, { playerId: bea.id }).expect(429);
  });

  it('count a repeat of an open report only as a request, and save and announce nothing', async () => {
    const env = { RESEND_API_KEY: 're_test', SAFETY_ALERT_FROM: 'alerts@example.org', FRONTEND_URL: 'https://cards.example.org' };
    jest.replaceProperty(process, 'env', { ...process.env, ...env });
    jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}'));
    const others = ['Eve', 'Fay'].map(name => _guest(name));
    _met(others);
    const first = await _report(ana, { playerId: bea.id });
    await _until(() => db.alertErrors.length);
    const before = db.calls.length;
    for (let i = 0; i < 10; i++) {
      const repeat = await _report(ana, { playerId: bea.id, reason: 'hate', note: NOTE });
      const [{ headers: { 'ratelimit-remaining': _left, ...headers }, ...answer }, known] = [repeat, first].map(_answer);
      const { 'ratelimit-remaining': _knownLeft, ...knownHeaders } = known.headers;
      expect({ ...answer, headers }).toEqual({ ...known, headers: knownHeaders });
    }
    expect(db.calls.slice(before)).not.toContain('submit_player_report');
    expect(db.calls.slice(before)).not.toContain('claim_report_alert');
    expect(db.player_reports).toHaveLength(1);
    for (const player of others) for (let i = 0; i < 10; i++) await _saved(player);
    for (let i = 0; i < 9; i++) await _saved(ana);
    await _report(cem, { playerId: bea.id }).expect(429);
  });

  it('count one report once when it is sent ten times at once', async () => {
    db.held.room_players = new Promise(resolve => { db.release = resolve; });
    const sent = Array.from({ length: 10 }, () => _report(ana, { playerId: bea.id }).then(res => res));
    // Long enough for all ten to arrive.
    await new Promise(resolve => setTimeout(resolve, 100));
    db.release();
    for (const { status, body } of await Promise.all(sent)) expect([status, body]).toEqual([201, RECEIVED]);
    expect(db.player_reports).toHaveLength(1);
    for (let i = 0; i < 9; i++) await _saved(ana);
    await _report(ana, { playerId: cem.id }).expect(429);
  });

  it('let the next report of a player through after one that failed or was refused', async () => {
    db.held.room_players = new Promise(resolve => { db.release = resolve; });
    const sent = [randomUUID(), bea.id].map(playerId => _report(ana, { playerId }).then(({ status }) => status));
    await _until(() => db.calls.includes('room_players'));
    db.release();
    expect(await Promise.all(sent)).toEqual([404, 201]);
    for (let i = 0; i < 9; i++) await _saved(ana);
    const over = [bea.id, cem.id, cem.id].map(playerId => _report(ana, { playerId, kind: 'name' }).then(({ status }) => status));
    expect(await Promise.all(over)).toEqual([429, 429, 429]);
  });

  it('do not keep a block waiting for a report', async () => {
    db.held.submit_player_report = new Promise(resolve => { db.release = resolve; });
    const reported = _report(ana, { playerId: bea.id }).then(({ status }) => status);
    await _until(() => db.calls.includes('submit_player_report'));
    await request(server).post('/api/safety/block').set('Authorization', `Bearer ${ana.token}`).send({ playerId: bea.id }).expect(200);
    db.release();
    expect(await reported).toBe(201);
  });

  it('count and save a report again once the first one is closed', async () => {
    await _report(ana, { playerId: bea.id }).expect(201);
    db.player_reports[0].status = 'dismissed';
    await _report(ana, { playerId: bea.id }).expect(201);
    expect(db.player_reports).toHaveLength(2);
    for (let i = 0; i < 8; i++) await _saved(ana);
    await _report(ana, { playerId: cem.id }).expect(429);
  });

  it('count nothing when the look for an open report fails', async () => {
    db.failing.player_reports = new Error('player_reports is down');
    const { body } = await _report(ana, { playerId: bea.id }).expect(503);
    expect(body.code).toBe('safety_unavailable');
    expect(db.player_reports).toEqual([]);
    db.failing = {};
    for (let i = 0; i < 10; i++) await _saved(ana);
  });

  it('count a report that could not be saved', async () => {
    db.failing.submit_player_report = new Error('submit_player_report is down');
    await _report(ana, { playerId: bea.id }).expect(503);
    db.failing = {};
    for (let i = 0; i < 9; i++) await _saved(ana);
    await _report(ana, { playerId: bea.id }).expect(429);
  });

  it('stop the twenty-first request of a player from any address, before the database', async () => {
    for (let i = 0; i < 20; i++) await _refused(ana, `10.1.0.${i}`);
    const before = db.calls.length;
    expect((await _report(ana, { playerId: bea.id }, '10.1.0.99').expect(429)).body).toEqual(TOO_MANY);
    expect(db.calls).toHaveLength(before);
  });

  it('stop the thirty-first report of an address', async () => {
    const others = ['Eve', 'Fay', 'Gus'].map(name => _guest(name));
    _met(others);
    for (const player of others) for (let i = 0; i < 10; i++) await _saved(player);
    await _report(ana, { playerId: bea.id }).expect(429);
    await _saved(ana, `${address}1`);
    expect(console.warn.mock.calls).toEqual([['[rate-limit] report-address POST /api/safety/reports']]);
  });

  it('count nothing for the address once a player is over their own ten', async () => {
    const others = ['Eve', 'Fay'].map(name => _guest(name));
    _met(others);
    for (let i = 0; i < 10; i++) await _saved(ana);
    for (let i = 0; i < 5; i++) await _report(ana, { playerId: bea.id }).expect(429);
    for (const player of others) for (let i = 0; i < 10; i++) await _saved(player);
    await _report(cem, { playerId: bea.id }).expect(429);
  });

  it('count no refused request for the address, not even while it runs', async () => {
    const others = Array.from({ length: 40 }, (_, i) => _guest(`Guest ${i}`));
    db.held.room_players = new Promise(resolve => { db.release = resolve; });
    const refused = others.map(player => _refused(player).then(({ status }) => status));
    await _until(() => db.calls.filter(name => name === 'room_players').length === 80);
    const saved = _saved(ana).then(({ status }) => status);
    await _until(() => db.calls.filter(name => name === 'room_players').length === 82);
    db.release();
    expect(await saved).toBe(201);
    await Promise.all(refused);
    for (let i = 0; i < 9; i++) await _saved(ana);
  });

  it('count a report once when its connection closes before the answer', async () => {
    const others = ['Eve', 'Fay'].map(name => _guest(name));
    _met(others);
    for (const player of others) for (let i = 0; i < 10; i++) await _saved(player);
    db.held.submit_player_report = new Promise(resolve => { db.release = resolve; });
    const before = db.calls.length;
    const closed = _report(ana, { playerId: bea.id });
    closed.end(() => {});
    await _until(() => db.calls.slice(before).includes('submit_player_report'));
    closed.abort();
    await new Promise(resolve => setTimeout(resolve, 50));
    db.release();
    await _until(() => db.player_reports.some(({ reporterId }) => reporterId === ana.id));
    for (let i = 0; i < 9; i++) await _saved(ana);
    for (const player of [ana, cem]) await _report(player, { playerId: bea.id, kind: 'name' }).expect(429);
    expect(console.warn.mock.calls.map(([line]) => line.split(' ')[1])).toEqual(['report-player', 'report-address']);
  });

  it('answer alike', async () => {
    const others = ['Eve', 'Fay', 'Gus', 'Hal', 'Ida'].map(name => _guest(name));
    _met(others);
    const [requests, saves, ...address30] = others;
    for (let i = 0; i < 20; i++) await _refused(requests);
    for (let i = 0; i < 10; i++) await _saved(saves);
    const answers = [await _report(requests, { playerId: bea.id }), await _report(saves, { playerId: bea.id })];
    for (const player of address30.slice(0, 2)) for (let i = 0; i < 10; i++) await _saved(player);
    answers.push(await _report(address30[2], { playerId: bea.id }));
    expect(console.warn.mock.calls.map(([line]) => line.split(' ')[1])).toEqual(['report-request', 'report-player', 'report-address']);
    const [first, ...rest] = answers.map(_answer).map(({ headers: { 'ratelimit-remaining': left, ...headers }, ...answer }) => ({ ...answer, headers }));
    expect(first).toMatchObject({ status: 429, body: TOO_MANY, headers: { 'ratelimit-limit': '200' } });
    expect(first.headers).not.toHaveProperty('retry-after');
    for (const answer of rest) expect(answer).toEqual(first);
  });

  it('answer each player by their own requests', async () => {
    const answers = [];
    for (const [name, send] of [['Eve', _refused], ['Fay', _saved]]) {
      const from = `${address}${answers.length}`;
      const other = _guest(name);
      await send(ana, from);
      answers.push([]);
      for (let i = 0; i < 21; i++) answers.at(-1).push(_answer(await _report(other, {}, from)));
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0].map(({ status }) => status)).toEqual([...Array(20).fill(404), 429]);
  });
});

describe('the lines of a player', () => {
  beforeEach(() => _met([ana, bea, cem]));

  it('are those of every game in that room, the newest first and each once', async () => {
    _played(LINE, 'Nice try', { hours: 3 });
    _played(LINE, 'Nice try', { hours: 1, outcome: 'denied' });
    _played(NEWER_LINE, 'Better luck next time', { hours: 2 });
    _played(randomUUID(), 'From another player', { player_id: cem.id });
    _played(randomUUID(), 'From another room', { room_id: randomUUID() });
    await _lines(ana).expect(200, { lines: [{ lineId: LINE, text: 'Nice try' }, { lineId: NEWER_LINE, text: 'Better luck next time' }] });
  });

  it('leave out what a moderator removed, by clip or by text', async () => {
    const third = randomUUID();
    _played(LINE, 'Nice try');
    _played(NEWER_LINE, 'Better luck next time');
    _played(third, 'Good game');
    db.safety[bea.id].removedLines = [{ lineId: LINE, textKey: 'gone' }, { lineId: randomUUID(), textKey: textKey('Better luck next time') }];
    await _lines(ana).expect(200, { lines: [{ lineId: third, text: 'Good game' }] });
  });

  it('are for adults, also while they are suspended', async () => {
    const teen = _guest('Tess', TEEN);
    const silent = _guest('Silent', { ageGroup: null, rulesVersion: null });
    _met([teen, silent]);
    _played(LINE, 'Nice try');
    for (const player of [teen, silent]) {
      const { body } = await _lines(player).expect(403);
      expect(body).toEqual({ error: expect.any(String), code: 'adults_only' });
    }
    db.safety[cem.id] = { ...ADULT, restrictions: [{ id: 'one', kind: 'suspended', expiresAt: null }] };
    await _lines(cem).expect(200, { lines: [{ lineId: LINE, text: 'Nice try' }] });
  });

  it('are not found without a shared room, and wait when the check fails', async () => {
    _played(LINE, 'Nice try');
    await _lines(_guest('Stranger')).expect(404, NOT_FOUND);
    await _lines(ana, { roomCode: 'OTHER1' }).expect(404, NOT_FOUND);
    await _lines(ana, { playerId: ana.id }).expect(404, NOT_FOUND);
    db.failing.player_safety = new Error('player_safety is down');
    await _lines(ana).expect(503);
  });

  it('come without a new look at that player, who may be at a table', async () => {
    db.safety[bea.id] = { ...ADULT };
    await policy.loadPolicies(db, [{ playerId: bea.id }]);
    const held = policy.getPolicy(bea.id);
    db.safety[bea.id] = { ...ADULT, blocked: [cem.id] };
    await _lines(ana).expect(200, { lines: [] });
    expect(policy.getPolicy(bea.id)).toBe(held);
  });

  it('wait when the check of that player fails', async () => {
    _played(LINE, 'Nice try');
    db.held.room_lines = new Promise(resolve => { db.release = resolve; });
    const answer = _lines(ana).expect(503).then(({ body }) => body);
    await _until(() => db.calls.includes('room_lines'));
    db.failing.player_safety = new Error('player_safety is down');
    db.release();
    expect((await answer).code).toBe('safety_unavailable');
  });

  it('stop at the sixty-first request of an hour, before the database', async () => {
    for (let i = 0; i < 30; i++) await _lines(ana).expect(200);
    for (let i = 0; i < 30; i++) await _lines(ana, { roomCode: 'OTHER1' }).expect(404);
    const before = db.calls.length;
    const { body } = await _lines(ana).expect(429);
    expect(body).toEqual({ error: expect.any(String), code: 'lines_limit' });
    expect(db.calls).toHaveLength(before);
    await _lines(cem).expect(200);
  });
});
