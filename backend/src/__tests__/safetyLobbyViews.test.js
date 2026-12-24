'use strict';

const http = require('node:http');
const { once } = require('node:events');
const request = require('supertest');
const WebSocket = require('ws');
const app = require('../index');
const { _setSupabaseClient } = require('../db/supabase');
const gameServer = require('../game/gameSocketServer');
const { _clearAll, getGame } = require('../game/gameStore');
const { allHalfSuitIds, buildHalfSuitMap } = require('../game/halfSuits');
const pendingRematches = require('../game/pendingRematchStore');
const rematches = require('../game/rematchStore');
const { _resetForTests: clearBlocklists } = require('../rooms/roomBlocklist');
const { generatedName } = require('../safety/names');
const policy = require('../safety/policy');
const { RULES_VERSION } = require('../safety/rules');
const { namesFor, viewFor } = require('../safety/views');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');

const CODE = 'LOBBY1';
const VARIANT = 'remove_7s';
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const TEEN = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION };

/** Only Bea has an account, because only an account can start a game over HTTP. */
const bea = { id: '22222222-2222-4222-8222-222222222222', token: 'account-token', displayName: 'Beatrix Typed' };
const server = http.createServer(app);
let port, db, sockets, ana, cat, dan;

const _json = value => JSON.parse(JSON.stringify(value));
const _appMade = ({ id }) => generatedName(id);

/** Rooms, profiles, saved games and safety answers, stored the way the real database functions store them. */
function _database() {
  const saved = {
    rooms: [], safety: { [bea.id]: ADULT }, safetyDown: false, checks: [],
    user_profiles: [{ id: bea.id, display_name: bea.displayName, avatar_id: 'avatar-3' }],
    user_stats: [{ user_id: bea.id, wins: 4, losses: 1, games_completed: 5 }],
  };

  async function _call(name, args) {
    if (name === 'player_safety') {
      saved.checks.push(args.p_player_ids);
      if (saved.safetyDown) return { data: null, error: new Error('down') };
      return { data: Object.fromEntries(args.p_player_ids.map(id => [id, { ...NOTHING_SAVED, ...saved.safety[id] }])), error: null };
    }
    if (name === 'leaderboard_entries') {
      const data = saved.user_stats.map(({ user_id, ...stats }) => {
        const { display_name, avatar_id } = saved.user_profiles.find(({ id }) => id === user_id);
        return { display_name, avatar_id, ...stats, user_id };
      });
      return { data, error: null, count: data.length };
    }
    if (name === 'save_game_update' || name === 'complete_game_update') {
      const { p_generation, p_sequence, p_event, p_checkpoint, p_status } = args;
      const [room] = saved.rooms;
      Object.assign(room, { status: p_status, game_generation: p_generation, game_start_id: null, game_sequence: p_sequence });
      if (p_checkpoint) Object.assign(room, { game_state: _json(p_checkpoint), checkpoint_sequence: p_sequence, game_updates: [] });
      else room.game_updates.push({ sequence: p_sequence, event: _json(p_event) });
    }
    return { data: true, error: null };
  }

  saved.rpc = (name, args) => {
    const reply = _call(name, args);
    const range = (from, to) => reply.then(({ data, ...rest }) => ({ ...rest, data: data.slice(from, to + 1) }));
    return Object.assign(reply, { abortSignal: () => reply, range });
  };
  saved.from = (table) => {
    const filters = [];
    let changes;
    const run = async () => {
      const rows = (saved[table] ?? []).filter(row => filters.every(matches => matches(row)));
      for (const row of rows) Object.assign(row, changes);
      return { data: _json(rows), error: null };
    };
    const query = {
      eq: (column, value) => { filters.push(row => (row[column] ?? null) === (value ?? null)); return query; },
      ilike: (column, value) => { filters.push(row => row[column].toLowerCase() === value.toLowerCase()); return query; },
      in: (column, values) => { filters.push(row => values.includes(row[column])); return query; },
      update: (values) => { changes = values; return query; },
      maybeSingle: async () => ({ data: (await run()).data[0] ?? null, error: null }),
      then: (resolve, reject) => run().then(resolve, reject),
    };
    for (const method of ['select', 'or', 'order', 'limit', 'abortSignal']) query[method] = () => query;
    return query;
  };
  saved.auth = { getUser: async token => token === bea.token
    ? { data: { user: { id: bea.id, user_metadata: {} } }, error: null }
    : { data: { user: null }, error: { status: 401 } } };
  return saved;
}

function _guest(displayName, answer) {
  const recoveryKey = `recovery-key-of-${displayName}-on-this-test-device`;
  const { token, session } = guests.createGuestSession(displayName, null, recoveryKey, { ...answer, answeredAt: Date.now() });
  return { id: session.sessionId, token, displayName, recoveryKey };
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

/** Opens a page of this player. Every frame they ever got stays in `player.frames`. */
async function _open(route, player, firstFrame) {
  const query = new URLSearchParams({ token: player.token, ...(player.recoveryKey && { guestRecoveryKey: player.recoveryKey }) });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${route}/${CODE}?${query}`);
  sockets.push(ws);
  player.ws = ws;
  player.frames ??= [];
  const before = player.frames.length;
  ws.on('message', data => player.frames.push(String(data)));
  return _until(() => _sent(player, firstFrame, before)[0]);
}

const _join = player => _open('room', player, 'connected');

function _sent({ frames }, type, from = 0) {
  return frames.slice(from).map(JSON.parse).filter(frame => frame.type === type);
}

/** Everything sent so far has arrived once the answer to a ping is back. */
async function _arrived(...players) {
  await Promise.all(players.map(({ ws }) => {
    const pong = once(ws, 'pong');
    ws.ping();
    return pong;
  }));
}

function _say(player, message) {
  player.ws.send(JSON.stringify(message));
}

async function _drop(player) {
  player.ws.terminate();
  await _until(() => !lobby.roomClients.get(CODE)?.has(player.id));
}

function _expectHidden(viewer, ...hidden) {
  for (const { displayName } of hidden) expect(viewer.frames.filter(frame => frame.includes(displayName))).toEqual([]);
}

const _nameIn = (people, { id }) => people.find(({ playerId, userId }) => (playerId ?? userId) === id).displayName;

/** Bea hosts, Ana blocked her, Cat is under 18 and Dan sees every name. */
async function _fillLobby() {
  db.rooms = [{
    id: 'room-lobby', code: CODE, status: 'waiting', player_count: 6, card_removal_variant: VARIANT, is_matchmaking: false,
    host_user_id: bea.id, host_guest_id: null, memory_hints_enabled: true, voice_enabled: false, game_updates: [],
  }];
  for (const player of [bea, ana, cat, dan]) await _join(player);
}

function _expectSeatNames(type) {
  const seatsOf = viewer => _sent(viewer, type)[0].seats;
  expect(_nameIn(seatsOf(dan), bea)).toBe(bea.displayName);
  expect(_nameIn(seatsOf(dan), cat)).toBe(cat.displayName);
  expect(_nameIn(seatsOf(ana), dan)).toBe(dan.displayName);
  for (const viewer of [ana, cat]) expect(_nameIn(seatsOf(viewer), bea)).toBe(_appMade(bea));
  expect(_nameIn(seatsOf(cat), dan)).toBe(_appMade(dan));
  const bots = seatsOf(dan).filter(({ isBot }) => isBot);
  expect(bots).toHaveLength(2);
  for (const viewer of [ana, bea, cat]) expect(seatsOf(viewer).filter(({ isBot }) => isBot)).toEqual(bots);
}

function _expectNoLeak() {
  _expectHidden(ana, bea);
  _expectHidden(cat, ana, bea, dan);
  const everyFrame = [ana, bea, cat, dan].flatMap(({ frames }) => frames);
  expect(everyFrame.filter(frame => /"(agreed|adult|ageGroup|answer|guestRecoveryKey)"/.test(frame))).toEqual([]);
}

function _stopGame() {
  gameServer.cancelTurnTimer(CODE);
  gameServer.cancelBotTimer(CODE);
  gameServer._clearAllSeatHolds();
  gameServer._clearAllReconnectWindows();
  rematches.clearRematch(CODE);
  _clearAll();
}

function _get(path, player) {
  const call = request(server).get(path);
  return player ? call.set('Authorization', `Bearer ${player.token}`) : call;
}

beforeAll(async () => {
  policy._setTestDefault(null);
  lobby.attachRoomSocketServer(server);
  gameServer.attachGameSocketServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});

beforeEach(() => {
  for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
  sockets = [];
  db = _database();
  _setSupabaseClient(db);
  ana = _guest('Anastasia Typed', ADULT);
  cat = _guest(generatedName('a name Cat picked'), TEEN);
  dan = _guest('Dandelion Typed', ADULT);
  delete bea.frames;
  db.safety[ana.id] = { blocked: [bea.id] };
});

afterEach(async () => {
  const closed = sockets.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => once(ws, 'close'));
  for (const ws of sockets) ws.terminate();
  await Promise.all(closed);
  // The server keeps a seat for whoever drops, and that must not reach the next test.
  await _until(() => !lobby.roomClients.get(CODE)?.size);
  _stopGame();
  lobby._resetRoomState();
  pendingRematches._clearAll();
  clearBlocklists();
  guests._clearStore();
  policy.dropIdlePolicies(new Set());
  _setSupabaseClient(null);
  jest.restoreAllMocks();
});

afterAll(() => new Promise(done => server.close(done)));

describe('the lobby', () => {
  it('shows each player their own names while people join, drop, come back and hand over the lobby', async () => {
    await _fillLobby();
    await _arrived(ana, bea, cat, dan);
    const roster = viewer => _sent(viewer, 'room_players').at(-1);
    const everyone = [bea, ana, cat, dan];
    const seen = viewer => everyone.map(player => _nameIn([...roster(viewer).players, ...roster(viewer).reconnecting], player));
    expect(seen(ana)).toEqual([_appMade(bea), ana.displayName, cat.displayName, dan.displayName]);
    expect(seen(bea)).toEqual(everyone.map(({ displayName }) => displayName));
    expect(seen(cat)).toEqual([_appMade(bea), _appMade(ana), cat.displayName, _appMade(dan)]);
    expect(seen(dan)).toEqual(everyone.map(({ displayName }) => displayName));

    const before = seen(ana);
    await _drop(bea);
    await _arrived(ana, cat, dan);
    expect(roster(ana).reconnecting).toEqual([expect.objectContaining({ userId: bea.id, displayName: _appMade(bea) })]);
    expect(roster(cat).reconnecting).toEqual([expect.objectContaining({ userId: bea.id, displayName: _appMade(bea) })]);
    expect(roster(dan).reconnecting).toEqual([expect.objectContaining({ userId: bea.id, displayName: bea.displayName })]);
    expect(seen(ana)).toEqual(before);
    await _join(bea);

    const newHost = viewer => _sent(viewer, 'host_changed').at(-1)?.newHostName;
    _say(bea, { type: 'make_host', targetId: dan.id });
    await _until(() => newHost(bea));
    _say(dan, { type: 'make_host', targetId: bea.id });
    await _until(() => _sent(dan, 'host_changed').length === 2);
    await _arrived(ana, cat);
    expect(_sent(ana, 'host_changed').map(({ newHostName }) => newHostName)).toEqual([dan.displayName, _appMade(bea)]);
    expect(_sent(cat, 'host_changed').map(({ newHostName }) => newHostName)).toEqual([_appMade(dan), _appMade(bea)]);
    expect(newHost(dan)).toBe(bea.displayName);
    _expectNoLeak();
  });

  it('tells a host who comes back who took over, under the name that host may see', async () => {
    db.safety[bea.id] = { ...ADULT, blocked: [dan.id] };
    await _fillLobby();
    await _drop(bea);
    await lobby._executeHostTransfer(CODE, bea.id, false, dan.id);
    await _join(bea);
    expect((await _until(() => _sent(bea, 'host_changed')[0])).newHostName).toBe(_appMade(dan));
    _expectHidden(bea, dan);
  });

  it('names the host to a removed player the way that player sees the host', async () => {
    await _fillLobby();
    for (const player of [ana, cat, dan]) _say(bea, { type: 'kick_player', targetId: player.id });
    const by = {};
    for (const player of [ana, cat, dan]) by[player.displayName] = (await _until(() => _sent(player, 'kicked')[0])).by;
    expect(by).toEqual({ [ana.displayName]: _appMade(bea), [cat.displayName]: _appMade(bea), [dan.displayName]: bea.displayName });
    _expectNoLeak();
  });

  it('gives each player only their own list of blocked people', async () => {
    await _fillLobby();
    expect(_sent(ana, 'connected')[0].blockedPlayerIds).toEqual([bea.id]);
    for (const player of [bea, cat, dan]) expect(_sent(player, 'connected')[0].blockedPlayerIds).toEqual([]);
  });

  it('writes a frame once for all who see the same', async () => {
    await _fillLobby();
    await _join(_guest(generatedName('a name Eve picked'), TEEN));
    const players = [ana, bea, cat, dan].map(({ id, displayName }) => ({ playerId: id, displayName }));
    const buildMessage = jest.fn(({ key }) => ({ type: 'test', key }));
    lobby.broadcastToViews(CODE, players, buildMessage);
    expect(buildMessage.mock.calls.map(([{ key }]) => key).sort()).toEqual(['full', `player:${ana.id}`, 'safe'].sort());
    await _arrived(ana, bea, cat, dan);
    expect([ana, bea, cat, dan].map(player => _sent(player, 'test')))
      .toEqual([`player:${ana.id}`, 'full', 'safe', 'full'].map(key => [{ type: 'test', key }]));
  });

  it('sends its frames without a look at the database', async () => {
    await _fillLobby();
    db.checks = [];
    _say(cat, { type: 'change_team', teamId: 1 });
    await _until(() => _sent(dan, 'room_players').at(-1).players.find(({ userId }) => userId === cat.id).teamId === 1);
    expect(db.checks).toEqual([]);
  });
});

describe('an invite', () => {
  const PATH = `/api/rooms/${CODE}`;
  const _read = async (viewer) => {
    const { body } = await _get(PATH, viewer).expect(200);
    return [body.viewerKnown, ...[bea, ana, cat, dan].map(player => _nameIn(body.room.players, player))];
  };

  it('names the players for a caller who has not joined, as far as the server knows them', async () => {
    await _fillLobby();
    const typed = [bea, ana, cat, dan].map(({ displayName }) => displayName);
    const appMade = [_appMade(bea), _appMade(ana), cat.displayName, _appMade(dan)];
    expect(await _read(_guest('Evelyn Typed', ADULT))).toEqual([true, ...typed]);
    expect(await _read(_guest('Teodora Typed', TEEN))).toEqual([true, ...appMade]);
    expect(await _read(ana)).toEqual([true, _appMade(bea), ...typed.slice(1)]);
    expect(await _read(cat)).toEqual([true, ...appMade]);
    expect(await _read(null)).toEqual([false, ...appMade]);
    db.safetyDown = true;
    expect(await _read(_guest('Frederica Typed', ADULT))).toEqual([true, ...appMade]);
  });
});

describe('the seats of a new game', () => {
  it('are named for each player when the lobby starts it', async () => {
    await _fillLobby();
    _say(bea, { type: 'start_game' });
    await _until(() => _sent(bea, 'lobby-starting').length);
    await _arrived(ana, cat, dan);
    _expectSeatNames('lobby-starting');
    _expectNoLeak();
  });

  it('are named for each player when HTTP starts it, and for the host in the reply', async () => {
    db.safety[bea.id] = { ...ADULT, blocked: [dan.id] };
    await _fillLobby();
    const { body, text } = await request(server).post(`/api/rooms/${CODE}/start`).set('Authorization', `Bearer ${bea.token}`).expect(200);
    await _arrived(ana, bea, cat, dan);
    _expectSeatNames('game_starting');
    _expectNoLeak();
    expect(body.seats).toEqual(_sent(bea, 'game_starting')[0].seats);
    expect([ana, bea, cat, dan].map(player => _nameIn(body.seats, player)))
      .toEqual([ana.displayName, bea.displayName, cat.displayName, _appMade(dan)]);
    _expectHidden(bea, dan);
    expect(text).not.toMatch(/"(agreed|adult|guestRecoveryKey)"/);
  });

  it('are named for each player when a rematch starts it', async () => {
    await _fillLobby();
    pendingRematches.setPendingRematch(CODE, {
      variant: VARIANT, playerCount: 6,
      players: [bea, ana, cat, dan].map(({ id, displayName, recoveryKey }, seatIndex) => ({
        seatIndex, playerId: id, displayName, avatarId: 'avatar-3', teamId: 1 + seatIndex % 2, isBot: false, isGuest: id !== bea.id,
        ...(recoveryKey && { guestRecoveryKey: recoveryKey }),
      })),
    });
    await lobby._executeRematchBotFill(CODE);
    await _arrived(ana, bea, cat, dan);
    expect(_sent(dan, 'lobby-starting')[0].isRematch).toBe(true);
    _expectSeatNames('lobby-starting');
    _expectNoLeak();
  });
});

describe('the results', () => {
  const _namesFor = async (viewer) => {
    const { body } = await _get(`/api/stats/game-summary/${CODE}`, viewer).expect(200);
    return [ana, bea, cat, dan].map(({ id }) => body.playerSummaries.find(({ playerId }) => playerId === id).displayName);
  };

  it('keep the same names after a restart, when the saved seats no longer hold an age', async () => {
    const eve = _guest('Evelyn Typed', ADULT);
    await _fillLobby();
    _say(bea, { type: 'start_game' });
    await _until(() => _sent(bea, 'lobby-starting').length);
    const gs = getGame(CODE);
    const [last, ...declared] = allHalfSuitIds();
    const cards = buildHalfSuitMap(VARIANT).get(last);
    gs.declaredSuits = new Map(declared.map((suit, i) => [suit, { teamId: 1 + i % 2, declaredBy: bea.id }]));
    for (const id of gs.hands.keys()) gs.hands.set(id, new Set(id === bea.id ? cards : []));
    gs.currentTurnPlayerId = bea.id;
    await gameServer.handleDeclare(CODE, bea.id, last, Object.fromEntries(cards.map(card => [card, bea.id])), null);
    const [room] = db.rooms;
    expect(room.status).toBe('completed');
    expect(room.game_state.players.filter(({ agreed }) => agreed)).toHaveLength(4);
    expect(JSON.stringify(room.game_state)).not.toContain('"adult"');

    const typed = [ana, bea, cat, dan].map(({ displayName }) => displayName);
    const appMade = [_appMade(ana), _appMade(bea), cat.displayName, _appMade(dan)];
    const asBlocker = [ana.displayName, _appMade(bea), cat.displayName, dan.displayName];
    const _check = async () => {
      expect(await _namesFor(eve)).toEqual(typed);
      expect(await _namesFor(dan)).toEqual(typed);
      expect(await _namesFor(ana)).toEqual(asBlocker);
      expect(await _namesFor(cat)).toEqual(appMade);
      expect(await _namesFor(null)).toEqual(appMade);
    };
    await _check();

    for (const ws of sockets) ws.terminate();
    _stopGame();
    policy.dropIdlePolicies(new Set());
    await _check();

    policy.dropIdlePolicies(new Set());
    await _open('game', dan, 'game_init');
    await _check();

    // A moderator cleared Bea's answer. The seat still says that she agreed.
    delete db.safety[bea.id];
    const cleared = [ana.displayName, _appMade(bea), cat.displayName, dan.displayName];
    policy.dropIdlePolicies(new Set());
    expect(await _namesFor(dan)).toEqual(cleared);

    // At the table too, and what this game says about Ana's name stays in this game.
    _stopGame();
    policy.dropIdlePolicies(new Set());
    await policy.loadPolicies(db, [{ playerId: dan.id, answer: { ...ADULT, answeredAt: Date.now() } }, { playerId: ana.id }]);
    const _atAnotherTable = () => viewFor(dan.id, []).nameOf({ playerId: ana.id, displayName: 'Another Typed', isGuest: true });
    expect(_atAnotherTable()).toBe(_appMade(ana));
    const { players } = await _open('game', dan, 'game_init');
    expect([ana, bea, cat, dan].map(player => _nameIn(players, player))).toEqual(cleared);
    expect(_atAnotherTable()).toBe(_appMade(ana));

    // The rematch vote shows the same names, to a player already at the table and to one who arrives.
    const _inTheVote = viewer => [ana, bea, cat, dan].map(player => _nameIn(_sent(viewer, 'rematch_vote_update').at(-1).playerVotes, player));
    await _arrived(dan);
    expect(_inTheVote(dan)).toEqual(cleared);
    _say(dan, { type: 'rematch_vote', vote: true });
    await _until(() => _sent(dan, 'rematch_vote_update').at(-1).yesCount === 3);
    expect(_inTheVote(dan)).toEqual(cleared);
    const table = await _open('game', ana, 'game_init');
    await _arrived(ana);
    expect(_inTheVote(ana)).toEqual([ana, bea, cat, dan].map(player => _nameIn(table.players, player)));
    _expectNoLeak();
  });
});

describe('rankings and profiles', () => {
  const PATHS = ['/api/stats/leaderboard', `/api/stats/profile/${bea.id}`, `/api/stats/profile/by-username/${encodeURIComponent(bea.displayName)}`];

  async function _nameAt(path, viewer) {
    const { body, text } = await _get(path, viewer).expect(200);
    expect(text).not.toContain(bea.id);
    return (body.profile ?? body.leaderboard[0]).displayName;
  }

  it.each(PATHS)('%s shows the typed name to an adult and an app-made one to everyone else', async (path) => {
    expect(await _nameAt(path)).toBe(_appMade(bea));
    expect(db.checks).toEqual([]);
    expect(await _nameAt(path, { token: 'a token the server forgot' })).toBe(_appMade(bea));
    expect(await _nameAt(path, cat)).toBe(_appMade(bea));
    expect(await _nameAt(path, ana)).toBe(_appMade(bea));
    expect(await _nameAt(path, dan)).toBe(bea.displayName);
    expect(await _nameAt(path, bea)).toBe(bea.displayName);
  });

  it.each(PATHS)('%s still answers, with app-made names, when the lookup of players or of the caller fails', async (path) => {
    db.safetyDown = true;
    expect(await _nameAt(path, dan)).toBe(_appMade(bea));
    db.safetyDown = false;
    expect(await _nameAt(path, dan)).toBe(bea.displayName);
    db.safetyDown = true;
    expect(await _nameAt(path, dan)).toBe(bea.displayName);
    expect(await _nameAt(path, ana)).toBe(_appMade(bea));

    db.auth.getUser = async () => ({ data: { user: null }, error: { name: 'AuthRetryableFetchError', status: 503 } });
    expect(await _nameAt(path, bea)).toBe(_appMade(bea));
  });

  it('the rankings give at most 100 players, and load them in one call, once', async () => {
    const people = Array.from({ length: 150 }, (_, i) => `${String(i).padStart(8, '0')}-3333-4333-8333-333333333333`);
    for (const id of people) {
      db.safety[id] = ADULT;
      db.user_profiles.push({ id, display_name: `Typed ${id.slice(0, 8)}`, avatar_id: null });
      db.user_stats.push({ user_id: id, wins: 1, losses: 4, games_completed: 5 });
    }
    const { body } = await _get('/api/stats/leaderboard?limit=1000', dan).expect(200);
    people.length = 99;
    expect(body.limit).toBe(100);
    expect(body.leaderboard.map(({ displayName }) => displayName))
      .toEqual([bea.displayName, ...people.map(id => `Typed ${id.slice(0, 8)}`)]);
    expect(db.checks).toHaveLength(1);
    expect([...db.checks[0]].sort()).toEqual([...people, bea.id, dan.id].sort());
  });
});

describe('names for a reply', () => {
  const answer = { ...ADULT, answeredAt: Date.now() };

  it('come from one load that holds each player once, and never cost the viewer their age', async () => {
    const rows = [
      { playerId: dan.id, displayName: dan.displayName, agreed: true },
      { playerId: ana.id, displayName: ana.displayName, isGuest: true, agreed: true },
      { playerId: ana.id, displayName: ana.displayName, isGuest: true, agreed: true },
      { playerId: bea.id, displayName: bea.displayName },
    ];
    const names = await namesFor(db, dan.id, rows, answer);
    expect(Object.fromEntries(names)).toEqual({
      [dan.id]: dan.displayName, [ana.id]: ana.displayName, [bea.id]: bea.displayName,
    });
    expect(db.checks.map(ids => [...ids].sort())).toEqual([[ana.id, bea.id, dan.id].sort()]);
    expect(policy.getPolicy(dan.id).ageGroup).toBe('adult');
  });

  it('are typed only for the game whose seat says so, when nothing tells the age of a guest', async () => {
    const _nameOfCat = async (row) => (await namesFor(db, dan.id, [{ playerId: cat.id, isGuest: true, ...row }], answer)).get(cat.id);
    expect(await _nameOfCat({ displayName: cat.displayName, agreed: true })).toBe(cat.displayName);
    expect(await _nameOfCat({ displayName: 'Catherine Typed' })).toBe(_appMade(cat));
    expect(await _nameOfCat({ displayName: cat.displayName })).toBe(cat.displayName);
    expect(await _nameOfCat({ displayName: 'Catherine Typed', agreed: true })).toBe('Catherine Typed');

    const _atTheTable = seat => viewFor(dan.id, []).nameOf({ playerId: cat.id, displayName: 'Catherine Typed', isGuest: true, ...seat });
    expect(_atTheTable({})).toBe(_appMade(cat));
    expect(_atTheTable({ agreed: true })).toBe('Catherine Typed');
    // The seat of a running game still holds the age, so there a lost policy shows nothing.
    for (const adult of [true, false]) expect(_atTheTable({ agreed: true, adult })).toBe(_appMade(cat));
    expect(_atTheTable({ agreed: true, isGuest: false })).toBe(_appMade(cat));
    // What Cat answered since then wins over the seat.
    policy.setAnswer(cat.id, { ...ADULT, rulesVersion: RULES_VERSION - 1, answeredAt: Date.now() });
    expect(_atTheTable({ agreed: true })).toBe(_appMade(cat));
  });

  it('do not change the name of the same guest in another game', async () => {
    await policy.loadPolicies(db, [{ playerId: dan.id, answer }, { playerId: cat.id }]);
    const _inGameA = () => viewFor(dan.id, []).nameOf({ playerId: cat.id, displayName: 'Catherine Typed', isGuest: true });
    expect(_inGameA()).toBe(_appMade(cat));
    const gameB = [{ playerId: cat.id, displayName: 'Catherine Typed', isGuest: true, agreed: true }];
    expect([...(await namesFor(db, dan.id, gameB, answer)).values()]).toEqual(['Catherine Typed']);
    expect(_inGameA()).toBe(_appMade(cat));
  });

  it('are all app-made when the load fails, except the viewer’s own', async () => {
    const rows = [dan, ana, bea].map(({ id, displayName }) => ({ playerId: id, displayName, isGuest: id !== bea.id, agreed: true }));
    const _names = async (people) => [...(await namesFor(db, dan.id, people, answer)).values()];
    expect(await _names(rows.slice(0, 2))).toEqual([dan.displayName, ana.displayName]);
    db.safetyDown = true;
    expect(await _names(rows)).toEqual([dan.displayName, _appMade(ana), _appMade(bea)]);
  });
});
