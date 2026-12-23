'use strict';

const http = require('node:http');
const { once } = require('node:events');
const request = require('supertest');
const WebSocket = require('ws');
const app = require('../index');
const { _setSupabaseClient } = require('../db/supabase');
const { fillWithBots } = require('../game/botFiller');
const { toPublicSeat } = require('../game/gameInitService');
const gameServer = require('../game/gameSocketServer');
const { markRoomAbandoned, persistGameState, readGameSnapshot, restoreGameState } = require('../game/gameState');
const { _clearAll, getConnection, getGame } = require('../game/gameStore');
const { allHalfSuitIds, buildHalfSuitMap } = require('../game/halfSuits');
const pendingRematches = require('../game/pendingRematchStore');
const rematches = require('../game/rematchStore');
const { generatedName } = require('../safety/names');
const policy = require('../safety/policy');
const { RULES_VERSION, UNDER_13_REFUSAL } = require('../safety/rules');
const { viewFor } = require('../safety/views');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_TOKEN = 'account-token';
const VARIANT = 'remove_7s';
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const TEEN = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION };
const UNDER_13 = { ageGroup: 'under_13', rulesVersion: RULES_VERSION };
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};
const NEW_ROOM = { playerCount: 6, cardRemovalVariant: VARIANT };
const BOT_NAMES = ['Ziggy', 'Mochi', 'Nova', 'Tango', 'Pebble', 'Echo', 'Jinx', 'Vega'];

const server = http.createServer(app);
let sockets;
let sentToPlayers;
let port;
let db;
let lastRoom = 0;

const _json = value => JSON.parse(JSON.stringify(value));

/** Rooms, saved games and safety answers, stored the way the real database functions store them. */
function _database() {
  const store = { rooms: [], roomChanges: [], safety: {}, safetyDown: false, checks: 0, hold: null, claimHold: null, saveHold: null };

  function _saveGame({ p_room_id, p_generation, p_sequence, p_event, p_checkpoint, p_status }) {
    const room = store.rooms.find(({ id }) => id === p_room_id);
    Object.assign(room, { status: p_status, game_generation: p_generation, game_start_id: null, game_sequence: p_sequence });
    if (p_checkpoint) Object.assign(room, { game_state: _json(p_checkpoint), checkpoint_sequence: p_sequence, game_updates: [] });
    else room.game_updates.push({ sequence: p_sequence, event: _json(p_event) });
  }

  async function _call(name, args) {
    if (name === 'player_safety') {
      store.checks++;
      await store.hold;
      if (store.safetyDown) return { data: null, error: new Error('down') };
      return { data: Object.fromEntries(args.p_player_ids.map(id => [id, { ...NOTHING_SAVED, ...store.safety[id] }])), error: null };
    }
    if (name === 'save_game_update' || name === 'complete_game_update') {
      await store.saveHold;
      _saveGame(args);
    }
    return { data: true, error: null };
  }

  store.rpc = (name, args) => {
    const reply = _call(name, args);
    return Object.assign(reply, { abortSignal: () => reply });
  };
  store.from = table => {
    const filters = [];
    let changes;
    const run = async () => {
      if (changes?.status === 'starting') await store.claimHold;
      const rows = (table === 'rooms' ? store.rooms : []).filter(row => filters.every(matches => matches(row)));
      for (const row of rows) Object.assign(row, changes);
      return { data: _json(rows), error: null };
    };
    const query = {
      select: () => query,
      order: () => query,
      limit: () => query,
      or: () => query,
      abortSignal: () => query,
      eq: (column, value) => { filters.push(row => (row[column] ?? null) === (value ?? null)); return query; },
      in: (column, values) => { filters.push(row => values.includes(row[column])); return query; },
      update: values => { changes = values; store.roomChanges.push(values); return query; },
      insert: values => { _addRoom(values); return query.eq('code', values.code); },
      maybeSingle: async () => ({ data: (await run()).data[0] ?? null, error: null }),
      single: () => query.maybeSingle(),
      then: (resolve, reject) => run().then(resolve, reject),
    };
    return query;
  };
  store.auth = {
    getUser: async token => token === ACCOUNT_TOKEN
      ? { data: { user: { id: ACCOUNT, user_metadata: {} } }, error: null }
      : { data: { user: null }, error: { status: 401 } },
  };
  return store;
}

function _addRoom(fields = {}) {
  const code = fields.code ?? `SAF${String(++lastRoom).padStart(3, '0')}`;
  const room = {
    id: `room-${code}`, code, status: 'waiting', player_count: 6, card_removal_variant: VARIANT, is_matchmaking: false,
    voice_enabled: false, memory_hints_enabled: true, host_user_id: null, host_guest_id: null, game_updates: [], ...fields,
  };
  db.rooms.push(room);
  return room;
}

async function _until(probe) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const found = probe();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out');
}

function _connect(route, room, { token, recoveryKey }, options) {
  const query = new URLSearchParams({ token, ...(recoveryKey && { guestRecoveryKey: recoveryKey }), ...options });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${route}/${room.code}?${query}`);
  const socket = { ws, frames: [], closed: once(ws, 'close').then(([code]) => code) };
  ws.on('message', data => {
    sentToPlayers.push(String(data));
    socket.frames.push(JSON.parse(data));
  });
  socket.frame = type => _until(() => socket.frames.find(frame => frame.type === type));
  sockets.push(socket);
  return socket;
}

async function _register(answer, { displayName = 'Alice', recoveryKey } = {}) {
  const { body } = await request(server).post('/api/auth/guest').send({ displayName, recoveryKey, ...answer }).expect(201);
  return { token: body.token, id: body.session.sessionId, displayName, recoveryKey };
}

function _post(path, { token }, body) {
  return request(server).post(path).set('Authorization', `Bearer ${token}`).send(body);
}

const account = { token: ACCOUNT_TOKEN, id: ACCOUNT, displayName: 'Player' };

function _suspend(id, expiresAt = null) {
  db.safety[id] = { ...db.safety[id], restrictions: [{ id: 'r1', kind: 'suspended', expiresAt }] };
}

/** Keeps the next calls of one kind waiting until the function it returns is called. */
function _hold(kind) {
  let release;
  db[kind] = new Promise(resolve => { release = resolve; });
  return release;
}

function _load(...players) {
  return policy.loadPolicies(db, players.map(({ id, token }) => ({ playerId: id, answer: guests.getGuestSession(token)?.answer })));
}

/** A moderator's suspension is in memory as soon as it is saved. */
function _suspendNow(player) {
  _suspend(player.id);
  return _load(player);
}

function _answerUnder13({ displayName, recoveryKey }) {
  return request(server).post('/api/auth/guest').send({ displayName, recoveryKey, ...UNDER_13 }).expect(403);
}

/** Deals a game to these players, with bots in the other seats. */
async function _deal(...players) {
  const room = _addRoom({ status: 'starting' });
  const seats = players.map(({ id, displayName, recoveryKey }, seatIndex) => ({
    seatIndex, playerId: id, displayName, avatarId: null, teamId: 1 + seatIndex % 2, isBot: false, isGuest: id !== ACCOUNT,
    ...(recoveryKey && { guestRecoveryKey: recoveryKey }),
  }));
  const bots = fillWithBots(6, new Map(seats.map(seat => [seat.seatIndex, seat])));
  const gs = await gameServer.startGame({
    roomCode: room.code, roomId: room.id, variant: VARIANT, playerCount: 6, hostPlayerId: players[0].id, seats: [...seats, ...bots],
  }, db);
  return { room, gs };
}

/** The first seat declares the last half-suit. */
async function _finish(gs) {
  const holder = gs.players[0].playerId;
  const [last, ...declared] = allHalfSuitIds();
  const cards = buildHalfSuitMap(VARIANT).get(last);
  gs.declaredSuits = new Map(declared.map((id, i) => [id, { teamId: 1 + i % 2, declaredBy: holder }]));
  for (const id of gs.hands.keys()) gs.hands.set(id, new Set(id === holder ? cards : []));
  gs.currentTurnPlayerId = holder;
  await gameServer.handleDeclare(gs.roomCode, holder, last, Object.fromEntries(cards.map(card => [card, holder])), null);
  expect(gs.status).toBe('completed');
}

function _stopGames() {
  for (const { code } of db.rooms) {
    gameServer.cancelTurnTimer(code);
    gameServer.cancelBotTimer(code);
    rematches.clearRematch(code);
  }
  gameServer._clearAllSeatHolds();
  gameServer._clearAllReconnectWindows();
  _clearAll();
}

/** Everything the server keeps in memory is gone. */
function _restart() {
  _stopGames();
  guests._clearStore();
  policy.dropIdlePolicies(new Set());
}

const _people = players => players.filter(({ isBot }) => !isBot).map(({ playerId }) => playerId);
const _claimed = () => _until(() => db.roomChanges.some(({ status }) => status === 'starting'));
const _seat = (players, { id }) => players.find(({ playerId }) => playerId === id);
const _flags = (players, player) => {
  const { agreed, adult } = _seat(players, player);
  return { agreed, adult };
};

beforeAll(async () => {
  policy._setTestDefault(null);
  lobby.attachRoomSocketServer(server);
  gameServer.attachGameSocketServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});

beforeEach(() => {
  sockets = [];
  sentToPlayers = [];
  db = _database();
  _setSupabaseClient(db);
  lobby._setSupabaseClientFactory(null);
  for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
});

afterEach(async () => {
  for (const { ws } of sockets) ws.terminate();
  await Promise.all(sockets.map(({ closed }) => closed));
  _restart();
  lobby._resetRoomState();
  pendingRematches._clearAll();
  _setSupabaseClient(null);
  jest.restoreAllMocks();
  // No frame may tell one player another's age group.
  expect(sentToPlayers.filter(frame => /"(agreed|adult|ageGroup)"/.test(frame))).toEqual([]);
});

afterAll(() => new Promise(done => server.close(done)));

describe('a guest from a page that never asked for an age', () => {
  it('cannot create, join or start, and is told to reload or update', async () => {
    const guest = await _register();
    const room = _addRoom({ host_guest_id: guest.id });

    for (const path of ['/api/rooms', `/api/rooms/${room.code}/join`, `/api/rooms/${room.code}/start`]) {
      const { body } = await _post(path, guest, NEW_ROOM).expect(403);
      expect(body).toEqual({ code: 'rules_required', error: expect.stringMatching(/reload the page or update the app/i) });
    }
    const socket = _connect('room', room, guest);
    expect(await socket.closed).toBe(4015);
    expect(socket.frames.slice(-2)).toEqual([
      { type: 'error', code: 'rules_required', message: expect.stringMatching(/reload the page or update the app/i) },
      { type: 'closing', code: 4015, reason: expect.any(String) },
    ]);
    expect(lobby.roomClients.get(room.code)?.size ?? 0).toBe(0);
  });

  it('comes back to a game they already sit in, without any look at the database', async () => {
    const guest = await _register();
    const { room } = await _deal(guest);
    db.safetyDown = true;

    await _post(`/api/rooms/${room.code}/join`, guest).expect(200);
    expect(await _connect('room', room, guest).closed).toBe(4007);
    db.checks = 0;
    await _connect('game', room, guest).frame('game_init');
    expect(db.checks).toBe(0);
  });

  it('joins at the first try after registering again with an answer, and still can after a sweep', async () => {
    const recoveryKey = 'recovery-key-of-one-guest-on-this-test-device';
    const before = await _register(undefined, { recoveryKey });
    const room = _addRoom();
    expect(await _connect('room', room, before).closed).toBe(4015);

    const after = await _register(ADULT, { recoveryKey });
    expect(after.id).toBe(before.id);
    await _connect('room', room, after).frame('connected');

    policy.dropIdlePolicies(new Set());
    await _post('/api/rooms', after, NEW_ROOM).expect(201);
  });
});

it('keeps an account saved as under 13 out of every room and game', async () => {
  const { room: game } = await _deal(account);
  db.safety[ACCOUNT] = UNDER_13;
  const room = _addRoom();

  expect((await _post('/api/rooms', account, NEW_ROOM).expect(403)).body).toEqual(UNDER_13_REFUSAL);
  expect((await _post(`/api/rooms/${game.code}/join`, account).expect(403)).body).toEqual(UNDER_13_REFUSAL);
  expect(await _connect('room', room, account).closed).toBe(4015);
  const socket = _connect('game', game, account);
  expect(await socket.closed).toBe(4015);
  expect(socket.frames).toContainEqual({ type: 'error', code: 'under_13', message: UNDER_13_REFUSAL.error });

  const logged = console.warn.mock.calls.flat().filter(line => String(line).includes(game.code));
  expect(logged).toEqual([expect.stringContaining('under_13')]);
  expect(logged[0]).not.toContain(ACCOUNT);
});

it('keeps a suspended account out until the date it is given', async () => {
  const { room: game } = await _deal(account);
  const until = Date.now() + 60_000;
  db.safety[ACCOUNT] = ADULT;
  _suspend(ACCOUNT, new Date(until).toISOString());
  const room = _addRoom();

  for (const path of ['/api/rooms', `/api/rooms/${room.code}/join`, `/api/rooms/${room.code}/start`, `/api/rooms/${game.code}/join`]) {
    const { body } = await _post(path, account, NEW_ROOM).expect(403);
    expect(body).toEqual({ error: expect.any(String), code: 'suspended', until });
  }
  for (const [route, where] of [['room', room], ['game', game]]) {
    const socket = _connect(route, where, account);
    expect(await socket.closed).toBe(4016);
    expect(socket.frames).toContainEqual({ type: 'error', code: 'suspended', message: expect.any(String), until });
  }
});

describe('when the safety check fails', () => {
  it('nobody takes a new seat, and the next try is admitted', async () => {
    const guest = await _register(ADULT);
    const seated = await _register(ADULT, { displayName: 'Bob' });
    const room = _addRoom();
    const bob = _connect('room', room, seated);
    await bob.frame('connected');
    db.safetyDown = true;

    for (const path of ['/api/rooms', `/api/rooms/${room.code}/join`, `/api/rooms/${room.code}/start`]) {
      const { body } = await _post(path, guest, NEW_ROOM).expect(503);
      expect(body).toEqual({ error: expect.any(String), code: 'safety_unavailable' });
    }
    expect(await _connect('room', room, guest).closed).toBe(4500);
    expect([...lobby.roomClients.get(room.code).keys()]).toEqual([seated.id]);
    expect(bob.frames.filter(({ type }) => type === 'room_players')).toHaveLength(1);

    db.safetyDown = false;
    await _connect('room', room, guest).frame('connected');
    await _post('/api/rooms', guest, NEW_ROOM).expect(201);
  });
});

describe('a lobby player who may no longer play', () => {
  const key = 'recovery-key-of-one-guest-on-this-test-device';
  const STARTED = { 'the lobby': 'lobby-starting', HTTP: 'game_starting' };
  let friend, room, host;

  beforeEach(async () => {
    db.safety[ACCOUNT] = ADULT;
    friend = await _register(ADULT, { displayName: 'Bob' });
    room = _addRoom({ host_user_id: ACCOUNT });
    host = await _enter(account);
  });

  async function _enter(player, where = room) {
    const socket = _connect('room', where, player);
    await socket.frame('connected');
    return socket;
  }

  async function _drop(socket, { id }) {
    socket.ws.terminate();
    await _until(() => !lobby.roomClients.get(room.code)?.has(id));
  }

  async function _start(how) {
    if (how === 'HTTP') return _post(`/api/rooms/${room.code}/start`, account);
    host.ws.send(JSON.stringify({ type: 'start_game' }));
  }

  /** Waits until this socket sees exactly these players connected, and these seats held. */
  function _sees(socket, connected, held) {
    const ids = list => list.map(({ userId }) => userId);
    return _until(() => {
      const roster = socket.frames.findLast(({ type }) => type === 'room_players');
      return JSON.stringify([ids(roster.players), ids(roster.reconnecting)]) === JSON.stringify([connected, held]) && roster;
    });
  }

  it.each(Object.keys(STARTED))('gets no seat when %s starts a game, connected or not', async (how) => {
    const kid = await _register(ADULT, { displayName: 'Carol', recoveryKey: key });
    const other = await _register(ADULT, { displayName: 'Dora' });
    const suspended = await _enter(friend);
    await _drop(await _enter(kid), kid);
    await _enter(other);
    await _suspendNow(friend);
    await _answerUnder13(kid);

    await _start(how);
    await host.frame(STARTED[how]);
    expect(_people(getGame(room.code).players).sort()).toEqual([ACCOUNT, other.id].sort());
    expect(getGame(room.code).players).toHaveLength(6);
    expect(await suspended.closed).toBe(4016);
  });

  it.each(Object.keys(STARTED))('gets no seat from %s when the refusal comes while the room is claimed', async (how) => {
    const suspended = await _enter(friend);
    const release = _hold('claimHold');
    const reply = _start(how);
    await _claimed();
    await _suspendNow(friend);
    release();
    await reply;

    await host.frame(STARTED[how]);
    expect(_people(getGame(room.code).players)).toEqual([ACCOUNT]);
    expect(await suspended.closed).toBe(4016);
  });

  it.each(Object.keys(STARTED))('does not start as the host through %s, and the claim is released', async (how) => {
    const release = _hold('claimHold');
    const reply = _start(how);
    await _claimed();
    await _suspendNow(account);
    release();

    if (how === 'HTTP') {
      const { status, body } = await reply;
      expect([status, body]).toEqual([403, { error: expect.any(String), code: 'suspended', until: null }]);
    } else {
      expect(await host.closed).toBe(4016);
    }
    expect(room.status).toBe('waiting');
    expect(getGame(room.code)).toBeUndefined();
  });

  it('is closed as a host who presses start, without a claim, and the crown moves on', async () => {
    const kid = await _register(ADULT, { displayName: 'Carol', recoveryKey: key });
    const own = _addRoom({ host_guest_id: kid.id });
    const kidSocket = await _enter(kid, own);
    const other = await _enter(friend, own);
    await _answerUnder13(kid);

    kidSocket.ws.send(JSON.stringify({ type: 'start_game' }));
    expect(await kidSocket.closed).toBe(4015);
    await other.frame('host_disconnected');
    await _sees(other, [friend.id], []);
    expect(db.roomChanges).toEqual([]);
    expect(getGame(own.code)).toBeUndefined();
  });

  it('loses the seat when another tab is refused, and the others see it', async () => {
    const first = await _enter(friend);
    await _suspendNow(friend);
    expect(await _connect('room', room, friend).closed).toBe(4016);
    expect(await first.closed).toBe(4016);
    await _sees(host, [ACCOUNT], []);
  });

  it('loses a held seat when they come back', async () => {
    await _drop(await _enter(friend), friend);
    await _sees(host, [ACCOUNT], [friend.id]);
    await _suspendNow(friend);
    expect(await _connect('room', room, friend).closed).toBe(4016);
    await _sees(host, [ACCOUNT], []);
  });

  it('keeps the held seat and the crown while only an answer is missing', async () => {
    const other = await _enter(friend);
    await _drop(host, account);
    delete db.safety[ACCOUNT];
    await _load(account);
    expect(await _connect('room', room, account).closed).toBe(4015);
    await _sees(other, [friend.id], [ACCOUNT]);

    db.safety[ACCOUNT] = ADULT;
    await _enter(account);
    const { players } = await _sees(other, [friend.id, ACCOUNT], []);
    expect(players[1].isHost).toBe(true);
  });
});

it('lets a host whose seat is held come back while the safety check fails', async () => {
  const guest = await _register(ADULT);
  const room = _addRoom({ host_guest_id: guest.id });
  const before = _connect('room', room, guest);
  await before.frame('connected');
  await _connect('room', room, await _register(ADULT, { displayName: 'Bob' })).frame('connected');
  before.ws.terminate();
  await _until(() => !lobby.roomClients.get(room.code).has(guest.id));

  db.safetyDown = true;
  const after = _connect('room', room, guest);
  await after.frame('connected');
  const { players } = await after.frame('room_players');
  expect(players.find(({ userId }) => userId === guest.id).isHost).toBe(true);
});

describe('while the lobby waits for the check', () => {
  let guest, room, release;

  beforeEach(async () => {
    guest = await _register(ADULT);
    room = _addRoom();
    release = _hold('hold');
  });

  it('a socket that closes takes no seat', async () => {
    const socket = _connect('room', room, guest);
    await _until(() => db.checks);
    socket.ws.terminate();
    await socket.closed;
    release();
    await _connect('room', room, await _register(ADULT)).frame('connected');
    expect(lobby.roomClients.get(room.code).has(guest.id)).toBe(false);
  });

  it('a room that starts is not joined', async () => {
    const socket = _connect('room', room, guest);
    await _until(() => db.checks);
    room.status = 'in_progress';
    release();
    expect(await socket.closed).toBe(4007);
  });
});

it('leaves the lobby to a guest host who signs in to an account that has no answer yet', async () => {
  const guest = await _register(ADULT);
  const room = _addRoom({ host_guest_id: guest.id });
  await _connect('room', room, guest).frame('connected');
  const signedIn = _connect('room', room, account, { resumeGuest: 1 });
  signedIn.ws.once('open', () => signedIn.ws.send(JSON.stringify({ guestToken: guest.token })));
  expect(await signedIn.closed).toBe(4015);
  expect(db.roomChanges).toEqual([]);
  expect([...lobby.roomClients.get(room.code).keys()]).toEqual([guest.id]);
});

it('refuses a new seat before it looks at how full the room is', async () => {
  const room = _addRoom({ player_count: 1 });
  await _connect('room', room, await _register(ADULT)).frame('connected');
  expect(await _connect('room', room, await _register()).closed).toBe(4015);
  expect(await _connect('room', room, await _register(ADULT)).closed).toBe(4009);
});

it('spends the room creation limit only on requests that may create a room', async () => {
  const refused = await _register();
  const allowed = await _register(ADULT);
  jest.replaceProperty(process.env, 'NODE_ENV', 'production');
  for (let i = 0; i < 6; i++) await _post('/api/rooms', refused, NEW_ROOM).expect(403);
  await _post('/api/rooms', { token: 'nobody' }, NEW_ROOM).expect(401);
  for (let left = 4; left >= 0; left--) {
    await _post('/api/rooms', allowed).expect('RateLimit-Remaining', String(left)).expect(400);
  }
  await _post('/api/rooms', allowed).expect(429);
});

describe('coming back to a running game after a suspension', () => {
  it('closes with the suspension for a guest who only has a recovery key, also when they had left for good', async () => {
    const guest = await _register(ADULT, { recoveryKey: 'recovery-key-of-one-guest-on-this-test-device' });
    const friend = await _register(ADULT, { displayName: 'Bob' });
    const { room, gs } = await _deal(friend, guest);
    _suspend(guest.id);
    await _load(guest);
    guests._clearStore();

    expect(await _connect('game', room, guest).closed).toBe(4016);
    Object.assign(_seat(gs.players, guest), { isBot: true, abandoned: true });
    expect(await _connect('game', room, guest).closed).toBe(4016);
  });

  it('holds the seat, so that a bot takes over, when it comes while they take the seat back', async () => {
    const guest = await _register(ADULT);
    const { room, gs } = await _deal(await _register(ADULT, { displayName: 'Bob' }), guest);
    _seat(gs.players, guest).isBot = true;
    await persistGameState(gs, db);
    gameServer._clearAllSeatHolds();

    const release = _hold('saveHold');
    const socket = _connect('game', room, guest);
    await _until(() => gameServer._pendingReclaims.size);
    await _suspendNow(guest);
    release();
    expect(await socket.closed).toBe(4016);
    expect([...gameServer._seatHolds.keys()]).toEqual([`${room.code}:${guest.id}`]);
  });
});

describe('the two private flags of a seat', () => {
  let adult, teen;

  beforeEach(async () => {
    db.safety[ACCOUNT] = ADULT;
    adult = await _register(ADULT);
    teen = await _register(TEEN, { displayName: generatedName('teen') });
  });

  function _expectFlags(code) {
    const { players } = getGame(code);
    expect(_flags(players, account)).toEqual({ agreed: true, adult: true });
    expect(_flags(players, teen)).toEqual({ agreed: true, adult: false });
    for (const bot of players.filter(({ isBot }) => isBot)) expect(_json(bot)).not.toHaveProperty('agreed');
  }

  it.each(['the lobby', 'HTTP'])('are set when %s starts a game, and are in no reply', async (how) => {
    const room = _addRoom({ host_user_id: ACCOUNT });
    const host = _connect('room', room, account);
    await host.frame('connected');
    await _connect('room', room, teen).frame('connected');
    if (how === 'HTTP') {
      const { text } = await _post(`/api/rooms/${room.code}/start`, account).expect(200);
      expect(text).not.toMatch(/"(agreed|adult)"/);
    } else {
      host.ws.send(JSON.stringify({ type: 'start_game' }));
    }
    await host.frame(how === 'HTTP' ? 'game_starting' : 'lobby-starting');
    _expectFlags(room.code);
    expect(_flags(room.game_state.players, teen)).toEqual({ agreed: true, adult: false });
  });

  it('are not in the public form of a seat', () => {
    const seat = { playerId: 'a', displayName: 'Typed', agreed: true, adult: true, guestRecoveryKey: 'key' };
    expect(toPublicSeat(seat, viewFor(null, [seat]))).toEqual({ playerId: 'a', displayName: generatedName('a') });
  });

  it('are not in the updates saved between two checkpoints', async () => {
    const { room, gs } = await _deal(adult, teen);
    Object.assign(_seat(gs.players, teen), { isBot: true, botReplacedAt: Date.now() });
    await persistGameState(gs, db);
    expect(room.game_updates).toHaveLength(1);
    expect(JSON.stringify(room.game_updates)).not.toMatch(/agreed|adult/);
  });

  it('a lobby rematch stops without an error when its host may not play', async () => {
    const refused = await _register(undefined, { displayName: 'Carol' });
    await _load(teen, refused);
    const room = _addRoom({ host_guest_id: refused.id });
    const waiting = _connect('room', room, teen);
    await waiting.frame('connected');
    pendingRematches.setPendingRematch(room.code, {
      variant: VARIANT, playerCount: 6,
      players: [refused, teen].map(({ id, displayName }, seatIndex) => ({
        seatIndex, playerId: id, displayName, avatarId: null, teamId: 1 + seatIndex, isBot: false, isGuest: true,
      })),
    });
    await lobby._executeRematchBotFill(room.code);
    expect(db.roomChanges).toEqual([]);
    expect(getGame(room.code)).toBeUndefined();
    expect(waiting.frames.filter(({ type }) => type === 'error')).toEqual([]);
  });

  it('are set for a lobby rematch, which gives the seat of a refused player to a bot', async () => {
    const refused = await _register(undefined, { displayName: 'Carol' });
    await _load(account, teen, refused);
    const room = _addRoom({ host_user_id: ACCOUNT });
    pendingRematches.setPendingRematch(room.code, {
      variant: VARIANT, playerCount: 6,
      players: [account, teen, refused].map(({ id, displayName }, seatIndex) => ({
        seatIndex, playerId: id, displayName, avatarId: null, teamId: 1 + seatIndex % 2, isBot: false, isGuest: id !== ACCOUNT,
      })),
    });
    await lobby._executeRematchBotFill(room.code);
    _expectFlags(room.code);
    const { players } = getGame(room.code);
    expect(_seat(players, refused)).toBeUndefined();
    expect(players[2]).toMatchObject({ isBot: true, displayName: expect.not.stringContaining('Carol') });
  });

  describe('after a restart', () => {
    let room;

    beforeEach(async () => {
      adult = await _register(ADULT, { recoveryKey: 'recovery-key-of-an-adult-on-this-test-device' });
      teen = await _register(TEEN, { displayName: generatedName('teen'), recoveryKey: 'recovery-key-of-a-teen-on-this-test-device' });
      await _load(account, adult, teen);
      ({ room } = await _deal(adult, teen, account));
      _restart();
    });

    it('a failed check opens no game', async () => {
      db.safetyDown = true;
      expect(await _connect('game', room, adult).closed).toBe(4500);
      expect(getGame(room.code)).toBeUndefined();
      db.safetyDown = false;
      await _connect('game', room, adult).frame('game_init');
    });

    it('give a guest who has only a recovery key the same rights as before', async () => {
      await _connect('game', room, adult).frame('game_init');
      const { players } = getGame(room.code);
      expect(_flags(players, adult)).toEqual({ agreed: true, adult: true });
      expect(_flags(players, teen)).toEqual({ agreed: true, adult: false });
      expect(policy.isAdult(policy.getPolicy(adult.id))).toBe(true);
      expect(policy.isAdult(policy.getPolicy(ACCOUNT))).toBe(true);
      expect(policy.getPolicy(teen.id).ageGroup).toBe('13_to_17');
      expect(policy.seatRefusal(policy.getPolicy(teen.id))).toBeNull();
    });

    it('do not replace an answer the guest gave after it', async () => {
      await _register(TEEN, { displayName: generatedName('teen'), recoveryKey: adult.recoveryKey });
      // The seat's answer would win if it were dated now, but only once the clock has moved on.
      await new Promise(resolve => setTimeout(resolve, 10));
      await _connect('game', room, adult).frame('game_init');
      expect(policy.getPolicy(adult.id).ageGroup).toBe('13_to_17');
    });

    it('never answer for an account, whose saved answer a moderator can clear', async () => {
      delete db.safety[ACCOUNT];
      await _connect('game', room, adult).frame('game_init');
      expect(policy.getPolicy(ACCOUNT).ageGroup).toBeNull();
    });

    it('a player suspended meanwhile is refused as soon as the game is open', async () => {
      _suspend(adult.id);
      expect(await _connect('game', room, adult).closed).toBe(4016);
    });
  });
});

describe('what a finished game keeps', () => {
  let typedAdult, forgottenAdult, typedTeen, namedTeen, room, gs;

  beforeEach(async () => {
    typedAdult = await _register(ADULT, { recoveryKey: 'recovery-key-of-an-adult-on-this-test-device' });
    forgottenAdult = await _register(ADULT, { displayName: 'Bob' });
    typedTeen = await _register(ADULT, { displayName: 'Carol', recoveryKey: 'recovery-key-of-a-teen-on-this-test-device' });
    namedTeen = await _register(TEEN, { displayName: generatedName('teen') });
    const players = [typedAdult, forgottenAdult, typedTeen, namedTeen];
    await _load(...players);
    ({ room, gs } = await _deal(...players));
    // Carol said later that she is a teenager, and Bob's policy is gone, so only his seat can tell.
    await _register(TEEN, { displayName: generatedName('teen'), recoveryKey: typedTeen.recoveryKey });
    policy.dropIdlePolicies(new Set([typedAdult.id, typedTeen.id, namedTeen.id]));
  });

  function _expectKept(status) {
    expect(room.status).toBe(status);
    expect(room.game_updates).toEqual([]);
    const restored = restoreGameState(readGameSnapshot(room), room.code, room.id);
    for (const { players } of [room.game_state, restored]) {
      expect(JSON.stringify(players)).not.toContain('"adult"');
      expect(players.filter(({ agreed }) => agreed).map(({ playerId }) => playerId))
        .toEqual([typedAdult.id, forgottenAdult.id, namedTeen.id]);
      expect(_seat(players, typedTeen)).not.toHaveProperty('agreed');
    }
  }

  it('is who may show their name, and nobody’s age, when it was played to the end', async () => {
    expect(_flags(room.game_state.players, typedTeen)).toEqual({ agreed: true, adult: true });
    await _finish(gs);
    _expectKept('completed');
    expect(gs.players.some(player => 'adult' in player)).toBe(false);
  });

  it('is the same when the last player leaves it', async () => {
    for (const { id } of [forgottenAdult, typedTeen, namedTeen]) {
      Object.assign(_seat(gs.players, { id }), { isBot: true, botReplacedAt: Date.now() });
    }
    const socket = _connect('game', room, typedAdult);
    await socket.frame('game_init');
    socket.ws.send(JSON.stringify({ type: 'abandon_game' }));
    expect(await socket.closed).toBe(4014);
    _expectKept('abandoned');
  });

  it('is the same when the room is marked as abandoned', async () => {
    await markRoomAbandoned(room.code, db, gs);
    _expectKept('abandoned');
  });

  it('shows the same names after a restart, and claims nobody’s age', async () => {
    await _finish(gs);
    _restart();
    await _connect('game', room, typedAdult).frame('game_init');
    const { players } = getGame(room.code);
    policy.setAnswer(ACCOUNT, { ...ADULT, answeredAt: Date.now() });
    await _load({ id: ACCOUNT });
    const nameOf = ({ id }) => viewFor(ACCOUNT, players).nameOf(_seat(players, { id }));
    expect(nameOf(typedAdult)).toBe('Alice');
    expect(nameOf(typedTeen)).toBe(generatedName(typedTeen.id));
    expect(nameOf(namedTeen)).toBe(namedTeen.displayName);
    expect(policy.getPolicy(typedAdult.id).ageGroup).toBeNull();
  });

  it('is dropped from memory when its only reader is refused', async () => {
    await _finish(gs);
    _restart();
    _suspend(typedAdult.id);
    gs.rematchWindow = null;
    delete room.game_state.rematchWindow;
    expect(await _connect('game', room, typedAdult).closed).toBe(4016);
    expect(getGame(room.code)).toBeUndefined();
  });
});

describe('a rematch', () => {
  let host, friend, voters;

  beforeEach(async () => {
    host = await _register(ADULT);
    friend = await _register(ADULT, { displayName: 'Bob' });
    voters = [host, friend];
    await _load(host, friend);
  });

  async function _approve(gs) {
    await _finish(gs);
    for (const { id } of voters) await gameServer.handleRematchVote(gs.roomCode, id, true, getConnection(gs.roomCode, id));
    const { majorityReached, roundId } = rematches.getVoteSummary(gs.roomCode);
    expect(majorityReached).toBe(true);
    return roundId;
  }

  const _initiate = (room, { id }, roundId) =>
    gameServer.handleRematchInitiate(room.code, id, roundId, getConnection(room.code, id));

  it('gives the seats of players who left or may not play to bots with their own names', async () => {
    const left = await _register(ADULT, { displayName: 'Carol' });
    const unanswered = await _register(undefined, { displayName: 'Dora' });
    const suspended = await _register(ADULT, { displayName: 'Erin' });
    await _load(left, suspended);
    const { room, gs } = await _deal(host, friend, left, unanswered, suspended);
    const open = await Promise.all([host, friend, unanswered, suspended].map(async player => {
      const socket = _connect('game', room, player);
      await socket.frame('game_init');
      return socket;
    }));
    Object.assign(_seat(gs.players, left), { isBot: true, abandoned: true });
    for (const player of gs.players) player.teamId = 3 - player.teamId;
    const bot = { ...gs.players[5] };
    voters.push(unanswered);
    const roundId = await _approve(gs);
    _suspend(suspended.id);
    await _load(suspended);
    await _initiate(room, host, roundId);

    expect(await open[2].closed).toBe(4015);
    expect(await open[3].closed).toBe(4016);
    const { players } = getGame(room.code);
    expect(players.map(({ playerId }) => playerId).slice(0, 2)).toEqual([host.id, friend.id]);
    expect(players.map(({ teamId }) => teamId)).toEqual([2, 1, 2, 1, 2, 1]);
    for (const { displayName, isBot, isGuest, playerId } of players.slice(2, 5)) {
      expect({ isBot, isGuest }).toEqual({ isBot: true, isGuest: false });
      expect(BOT_NAMES).toContain(displayName);
      expect([left, unanswered, suspended].map(({ id }) => id)).not.toContain(playerId);
    }
    expect(new Set(players.map(({ displayName }) => displayName)).size).toBe(6);
    expect(players[5]).toMatchObject({ playerId: bot.playerId, displayName: bot.displayName });
    expect(_flags(players, friend)).toEqual({ agreed: true, adult: true });
  });

  it('is not started by a host who may not play, and the next host can start it', async () => {
    const unanswered = await _register(undefined, { displayName: 'Dora' });
    const { room, gs } = await _deal(unanswered, host, friend);
    const away = _connect('game', room, unanswered);
    await away.frame('game_init');
    const back = _connect('game', room, host);
    await Promise.all([back.frame('game_init'), _connect('game', room, friend).frame('game_init')]);
    const roundId = await _approve(gs);
    const delays = jest.spyOn(global, 'setTimeout');

    await _initiate(room, unanswered, roundId);
    expect(await away.closed).toBe(4015);
    expect(getGame(room.code)).toBe(gs);
    expect(room.status).toBe('completed');

    const [handOver] = await _until(() => delays.mock.calls.find(([, ms]) => ms === 10_000));
    handOver();
    const { hostPlayerId } = rematches.getVoteSummary(room.code);
    expect([host.id, friend.id]).toContain(hostPlayerId);
    await _initiate(room, { id: hostPlayerId }, roundId);
    const { players, status } = getGame(room.code);
    expect(status).toBe('active');
    expect(players[0]).toMatchObject({ isBot: true, displayName: expect.not.stringContaining('Dora') });
    expect(back.frames.at(-1).type).not.toBe('error');
  });

  it('gives the seat to a bot when the refusal comes while the room is claimed', async () => {
    const { room, gs } = await _deal(host, friend);
    const open = [host, friend].map(player => _connect('game', room, player));
    await Promise.all(open.map(socket => socket.frame('game_init')));
    const roundId = await _approve(gs);
    const release = _hold('claimHold');
    const started = _initiate(room, host, roundId);
    await _claimed();
    await _suspendNow(friend);
    release();
    await started;

    expect(_people(getGame(room.code).players)).toEqual([host.id]);
    expect(await open[1].closed).toBe(4016);
  });

  it('is released when its host is refused while the room is claimed', async () => {
    const { room, gs } = await _deal(host, friend);
    const open = [host, friend].map(player => _connect('game', room, player));
    await Promise.all(open.map(socket => socket.frame('game_init')));
    const roundId = await _approve(gs);
    const release = _hold('claimHold');
    const started = _initiate(room, host, roundId);
    await _claimed();
    await _suspendNow(host);
    release();
    await started;

    expect(await open[0].closed).toBe(4016);
    expect(getGame(room.code)).toBe(gs);
    expect(room.status).toBe('completed');
    expect(open[1].frames.at(-1).type).not.toBe('error');
    expect(open[1].ws.readyState).toBe(1);
  });
});
