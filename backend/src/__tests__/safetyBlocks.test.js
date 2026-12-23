'use strict';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const request = require('supertest');
const WebSocket = require('ws');
const app = require('../index');
const { _setSupabaseClient } = require('../db/supabase');
const { fillWithBots } = require('../game/botFiller');
const gameServer = require('../game/gameSocketServer');
const { serializeForPlayer } = require('../game/gameState');
const { _clearAll, getGame } = require('../game/gameStore');
const { allHalfSuitIds, buildHalfSuitMap } = require('../game/halfSuits');
const rematches = require('../game/rematchStore');
const { _resetForTests: clearBlocklists } = require('../rooms/roomBlocklist');
const live = require('../safety/live');
const { generatedName } = require('../safety/names');
const policy = require('../safety/policy');
const { recordRoomPlayers, resolveTarget, sharedRooms } = require('../safety/records');
const { RULES_VERSION } = require('../safety/rules');
const { textKey } = require('../safety/textRules');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');

const CODE = 'BLOCK1';
const VARIANT = 'remove_7s';
const DAY = 24 * 60 * 60 * 1000;
const NOTHING_SAVED = { ageGroup: null, rulesVersion: null, answeredAt: null, removedNames: [], removedLines: [] };
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const TEEN = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION };
const SUITS = allHalfSuitIds();
const _cards = suit => buildHalfSuitMap(VARIANT).get(suit);

const bea = { id: '22222222-2222-4222-8222-222222222222', token: 'account-token', displayName: 'Beatrix Typed' };
const server = http.createServer(app);
let port, db, sockets, gates, ana, cat, dan;

const _json = value => JSON.parse(JSON.stringify(value));
const _appMade = ({ id }) => generatedName(id);
const _ago = days => new Date(Date.now() - days * DAY).toISOString();

/** ilike the way PostgREST runs it: % and * stand for anything, _ for one character, and a backslash makes one literal. */
function _matcher(pattern) {
  const source = pattern.replace(/\\(.)|([%*])|(_)|([^\\%*_]+)/gs, (_all, literal, any, one, text) =>
    any ? '.*' : one ? '.' : (literal ?? text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${source}$`, 'is');
}

/** The safety tables, rooms and profiles, stored the way the real database functions store them. */
function _database() {
  const saved = {
    rooms: [], player_blocks: [], room_players: [], restrictions: [], safety: { [bea.id]: ADULT }, calls: [],
    // Calls and tables in `failing` answer with an error, and one in `held` waits for its promise.
    failing: new Set(), held: {},
    // The next one in `late` runs at once but answers after its promise, and the next one in `lost` runs but answers with an error.
    late: {}, lost: new Set(),
    user_profiles: [{ id: bea.id, display_name: bea.displayName, avatar_id: 'avatar-3' }],
  };
  const functions = {
    player_safety: ({ p_player_ids: ids }) => Object.fromEntries(ids.map(id => [id, {
      ...NOTHING_SAVED, ...saved.safety[id],
      restrictions: saved.restrictions.filter(held => held.player === id && !held.lifted).map(({ kind }, i) => ({ id: `${id}-${i}`, kind, expiresAt: null })),
      blocked: saved.player_blocks.filter(row => row.blocker_id === id).map(row => row.blocked_id),
    }])),
    record_room_players({ p_room_id, p_room_code, p_players }) {
      for (const { playerId, isGuest, displayName } of p_players) {
        const row = { room_id: p_room_id, room_code: p_room_code, player_id: playerId, is_guest: isGuest, display_name: displayName };
        const known = saved.room_players.find(other => Object.keys(row).every(column => other[column] === row[column]));
        Object.assign(known ?? row, { last_seen_at: new Date().toISOString() });
        if (!known) saved.room_players.push(row);
      }
      return null;
    },
    merge_guest_safety({ p_guest_id: guest, p_account_id: account }) {
      const _find = row => saved.player_blocks.find(other => other.blocker_id === row.blocker_id && other.blocked_id === row.blocked_id);
      for (const row of saved.player_blocks.filter(({ blocker_id: id, merged }) => id === guest && !merged)) {
        row.merged = true;
        const own = { ...row, blocker_id: account, blocker_is_guest: false, copied_to: [...row.copied_to], merged: false };
        const known = _find(own);
        if (known) known.copied_to.push(...own.copied_to);
        else if (row.blocked_id !== account) saved.player_blocks.push(own);
      }
      for (const row of [...saved.player_blocks]) {
        if (row.blocked_id !== guest || row.blocker_id === account || row.copied_to.includes(account)) continue;
        row.copied_to.push(account);
        const copy = { ...row, blocked_id: account, copied_to: [] };
        if (!_find(copy)) saved.player_blocks.push(copy);
      }
      for (const held of [...saved.restrictions]) {
        const isCopied = saved.restrictions.some(other => other.player === account && other.origin === held.origin);
        if (held.player === guest && !held.lifted && !isCopied) saved.restrictions.push({ ...held, player: account });
      }
      return null;
    },
    save_safety_answer({ p_user_id, p_age_group, p_rules_version }) {
      saved.safety[p_user_id] = { ageGroup: p_age_group, rulesVersion: p_rules_version, answeredAt: new Date().toISOString() };
      return null;
    },
    save_game_update({ p_generation, p_sequence, p_event, p_checkpoint, p_status }) {
      const [room] = saved.rooms;
      Object.assign(room, { status: p_status, game_generation: p_generation, game_start_id: null, game_sequence: p_sequence });
      if (p_checkpoint) Object.assign(room, { game_state: _json(p_checkpoint), checkpoint_sequence: p_sequence, game_updates: [] });
      else room.game_updates.push({ sequence: p_sequence, event: _json(p_event) });
      return null;
    },
  };
  functions.complete_game_update = functions.save_game_update;

  async function _answer(name, run, sent) {
    saved.calls.push(name);
    await saved.held[name];
    // As a real one, it quotes what was sent.
    if (saved.failing.has(name)) return { data: null, error: Object.assign(new Error(`${name} is down: ${JSON.stringify(sent)}`), { code: '57P03' }) };
    const data = run();
    const wait = saved.late[name];
    delete saved.late[name];
    await wait;
    if (saved.lost.delete(name)) return { data: null, error: new Error(`the answer of ${name} is lost`) };
    return { data, error: null };
  }
  saved.rpc = (name, args) => {
    const reply = _answer(name, () => functions[name]?.(args) ?? null, args);
    return Object.assign(reply, { abortSignal: () => reply });
  };
  saved.from = (table) => {
    const filters = [];
    let write = rows => rows;
    let limit = Infinity;
    let sort = () => 0;
    const run = () => _answer(table, () => {
      const rows = (saved[table] ?? []).filter(row => filters.every(matches => matches(row)));
      return _json(write(rows).toSorted(sort).slice(0, limit));
    });
    const _where = matches => { filters.push(matches); return query; };
    const query = {
      eq: (column, value) => _where(row => (row[column] ?? null) === (value ?? null)),
      gte: (column, value) => _where(row => row[column] >= value),
      in: (column, values) => _where(row => values.includes(row[column])),
      ilike: (column, pattern) => _where(row => _matcher(pattern).test(row[column])),
      order: (column, { ascending = true } = {}) => {
        sort = (a, b) => (a[column] < b[column] ? -1 : a[column] > b[column] ? 1 : 0) * (ascending ? 1 : -1);
        return query;
      },
      limit: (count) => { limit = count; return query; },
      update: (values) => { write = rows => rows.map(row => Object.assign(row, values)); return query; },
      delete: () => { write = (rows) => { saved[table] = saved[table].filter(row => !rows.includes(row)); return rows; }; return query; },
      upsert: (row, { onConflict, ignoreDuplicates }) => {
        write = () => {
          const known = saved[table].some(other => onConflict.split(',').every(column => other[column] === row[column]));
          if (known && !ignoreDuplicates) throw new Error('This would overwrite what is saved');
          if (!known) saved[table].push({ created_at: new Date().toISOString(), copied_to: [], merged: false, ...row });
          return [];
        };
        return query;
      },
      maybeSingle: async () => {
        const { data, error } = await run();
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve, reject) => run().then(resolve, reject),
    };
    for (const method of ['select', 'or', 'not', 'is', 'range', 'abortSignal']) query[method] = () => query;
    return query;
  };
  saved.auth = { getUser: async token => token === bea.token
    ? { data: { user: { id: bea.id, user_metadata: {} } }, error: null }
    : { data: { user: null }, error: { status: 401 } } };
  return saved;
}

function _guest(displayName, answer = ADULT, recoveryKey = `recovery-key-of-${displayName}-on-this-test-device`) {
  const { token, session } = guests.createGuestSession(displayName, null, recoveryKey, { ...answer, answeredAt: Date.now() });
  return { id: session.sessionId, token, displayName, recoveryKey };
}

function _addRoom(code = CODE, values = {}) {
  const room = {
    id: randomUUID(), code, status: 'waiting', player_count: 6, card_removal_variant: VARIANT, is_matchmaking: false,
    host_user_id: bea.id, host_guest_id: null, memory_hints_enabled: true, voice_enabled: false, game_updates: [], ...values,
  };
  db.rooms.push(room);
  return room;
}

/** Someone who shared a room with Ana and is not here now. */
function _metBefore({ id, displayName }, days = 1, code = 'EARLY1') {
  const room = { room_id: randomUUID(), room_code: code, is_guest: false, last_seen_at: _ago(days) };
  db.room_players.push({ ...room, player_id: ana.id, display_name: ana.displayName }, { ...room, player_id: id, display_name: displayName });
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

function _open(route, player, query = {}, code = CODE) {
  const search = new URLSearchParams({ token: player.token, ...(player.recoveryKey && { guestRecoveryKey: player.recoveryKey }), ...query });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${route}/${code}?${search}`);
  sockets.push(ws);
  Object.assign(player, { ws, closed: once(ws, 'close').then(([closeCode]) => closeCode) });
  player.frames ??= [];
  player.seen = player.frames.length;
  ws.on('message', data => player.frames.push(String(data)));
  return ws;
}

/** Joins the lobby and gives the first frame. */
async function _join(player, code) {
  _open('room', player, {}, code);
  return _until(() => _new(player).find(({ type }) => type === 'connected'));
}

async function _joinGame(player, updates) {
  _open('game', player, updates && { updates });
  return _until(() => _new(player).find(({ type }) => type === 'game_init'));
}

/** Bea opens the lobby with proof that this guest is hers. */
function _signIn(guest) {
  const ws = _open('room', bea, { resumeGuest: 1 });
  ws.once('open', () => ws.send(JSON.stringify({ guestToken: guest.token })));
}

/** What a player got since the last `_mark`, without the frames that come by the clock. */
function _new({ frames, seen }) {
  return frames.slice(seen).map(frame => JSON.parse(frame)).filter(({ type }) => type !== 'heartbeat' && !/tick|timer/.test(type));
}

function _mark(...players) {
  for (const player of players) player.seen = player.frames.length;
}

/** Everything sent so far has arrived once the answer to a ping is back. */
async function _arrived(...players) {
  await Promise.all(players.map(({ ws }) => {
    const pong = once(ws, 'pong');
    ws.ping();
    return pong;
  }));
}

async function _drop(player) {
  player.ws.terminate();
  await _until(() => ![...lobby.roomClients.values()].some(clients => clients.has(player.id)));
}

const _nameIn = (people, { id }) => people.find(({ playerId, userId }) => (playerId ?? userId) === id)?.displayName;

function _send(method, path, player, body) {
  return request(server)[method](`/api/safety/${path}`).set('Authorization', `Bearer ${player.token}`).send(body);
}

const _post = (path, player, body) => _send('post', path, player, body);
const _people = async player => (await _send('get', 'people', player).expect(200)).body;

async function _block(player, body) {
  await _post('block', player, body).expect(200, { blocked: true });
}

async function _unblock(player, { id }) {
  await _post('unblock', player, { playerId: id }).expect(200, { blocked: false });
}

function _saveBlock(blocker, blocked, values) {
  db.player_blocks.push({
    blocker_id: blocker.id, blocked_id: blocked.id, blocker_is_guest: blocker !== bea, known_name: blocked.displayName,
    created_at: _ago(0), copied_to: [], merged: false, ...values,
  });
}

const _blocksOf = ({ id }) => db.player_blocks.filter(row => row.blocker_id === id).map(row => row.blocked_id);

function _gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  gates.push(release);
  return { promise, release };
}

const _listOf = blocked => ({ type: 'blocked_players', blockedPlayerIds: blocked.map(({ id }) => id) });
const _lists = player => _new(player).filter(({ type }) => type === 'blocked_players');
const _namesFor = (viewer, { id }) => _new(viewer).filter(({ type }) => type === 'room_players').map(({ players }) => _nameIn(players, { id }));

/** Bea hosts. */
async function _fillLobby(...players) {
  const room = _addRoom();
  for (const player of players) await _join(player);
  await _arrived(...players);
  _mark(...players);
  return room;
}

/** Bea hosts, and it is Ana's turn. */
async function _start(updates) {
  const { id: roomId } = _addRoom(CODE, { status: 'starting' });
  const people = [ana, cat, bea, dan];
  const seats = people.map(({ id, displayName, recoveryKey }, seatIndex) => ({
    seatIndex, playerId: id, displayName, avatarId: 'avatar-3', teamId: 1 + seatIndex % 2, isBot: false, isGuest: id !== bea.id,
    ...(recoveryKey && { guestRecoveryKey: recoveryKey }),
  }));
  await policy.loadPolicies(db, people.map(({ id, token }) => ({ playerId: id, answer: guests.getGuestSession(token)?.answer })));
  await gameServer.startGame({
    roomCode: CODE, roomId, generation: randomUUID(), variant: VARIANT, playerCount: 6, hostPlayerId: bea.id,
    seats: [...seats, ...fillWithBots(6, new Map(seats.map(seat => [seat.seatIndex, seat])))],
  }, db);
  for (const player of people) await _joinGame(player, updates);
  await _arrived(...people);
  return getGame(CODE);
}

/** What the page shows after these frames, worked out the way the page does it. */
function _shown({ frames }) {
  let players, state;
  for (const frame of frames.map(text => JSON.parse(text))) {
    if (frame.type === 'game_init') ({ players, gameState: state } = frame);
    if (frame.type === 'game_players') players = frame.players;
    if (frame.type === 'game_state') state = frame.state;
    if (frame.type !== 'game_delta') continue;
    state = { ...state, ...frame.state };
    if (state.askHandoffFrom === null) delete state.askHandoffFrom;
    players = players.map(player => ({ ...player, ...frame.players?.find(({ playerId }) => playerId === player.playerId) }));
  }
  return { players, state };
}

async function _checkTables(...viewers) {
  await _arrived(...viewers);
  for (const viewer of viewers) {
    const { players, gameState } = _json(serializeForPlayer(getGame(CODE), viewer.id));
    expect(_shown(viewer)).toEqual({ players, state: gameState });
  }
}

function _stopGame() {
  gameServer._cancelAskHandoff(getGame(CODE));
  gameServer.cancelTurnTimer(CODE);
  gameServer.cancelBotTimer(CODE);
  gameServer.cancelPostDeclarationTimer(CODE);
  gameServer._clearAllSeatHolds();
  gameServer._clearAllReconnectWindows();
  rematches.clearRematch(CODE);
  _clearAll();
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
  gates = [];
  db = _database();
  _setSupabaseClient(db);
  ana = _guest('Anastasia Typed');
  cat = _guest(generatedName('a name Cat picked'), TEEN);
  dan = _guest('Dandelion Typed');
  for (const key of ['frames', 'seen', 'ws', 'closed']) delete bea[key];
});

afterEach(async () => {
  db.failing.clear();
  // Also after a test that failed halfway, or its requests would keep the server open.
  for (const release of gates) release();
  const closed = sockets.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => once(ws, 'close'));
  for (const ws of sockets) ws.terminate();
  await Promise.all(closed);
  // The server keeps a seat for whoever drops, and that must not reach the next test.
  await _until(() => !lobby.roomClients.size);
  _stopGame();
  lobby._resetRoomState();
  clearBlocklists();
  guests._clearStore();
  policy.dropIdlePolicies(new Set());
  _setSupabaseClient(null);
  jest.restoreAllMocks();
});

afterAll(() => new Promise(done => server.close(done)));

describe('a block in a lobby', () => {
  it('changes the next frame of the blocker and sends the others nothing', async () => {
    await _fillLobby(bea, ana, dan);
    await _block(ana, { playerId: bea.id });
    await _arrived(ana, bea, dan);
    expect(_new(ana)).toEqual([_listOf([bea]), expect.objectContaining({ type: 'room_players' })]);
    expect(_namesFor(ana, bea)).toEqual([_appMade(bea)]);
    expect(_namesFor(ana, dan)).toEqual([dan.displayName]);
    expect([bea, dan].map(_new)).toEqual([[], []]);
    expect(db.player_blocks).toEqual([expect.objectContaining({
      blocker_id: ana.id, blocked_id: bea.id, blocker_is_guest: true, known_name: bea.displayName,
    })]);

    _mark(ana);
    await _unblock(ana, bea);
    await _arrived(ana, bea, dan);
    expect(_new(ana)).toEqual([_listOf([]), expect.objectContaining({ type: 'room_players' })]);
    expect(_namesFor(ana, bea)).toEqual([bea.displayName]);
    expect([bea, dan].map(_new)).toEqual([[], []]);
    expect(db.player_blocks).toEqual([]);

    await _block(bea, { playerId: ana.id });
    expect(db.player_blocks).toEqual([expect.objectContaining({ blocker_id: bea.id, blocked_id: ana.id, blocker_is_guest: false })]);
  });

  it('survives a reconnect, a new room, a new name and a policy that memory dropped', async () => {
    await _fillLobby(bea, ana, dan);
    await _block(ana, { playerId: bea.id });
    const _hidden = async (code) => {
      expect((await _join(ana, code)).blockedPlayerIds).toEqual([bea.id]);
      await _arrived(ana);
      expect(_nameIn(_new(ana).find(({ type }) => type === 'room_players').players, bea)).toBe(_appMade(bea));
    };
    await _drop(ana);
    await _hidden();

    await _drop(ana);
    lobby._resetRoomState();
    policy.dropIdlePolicies(new Set());
    _addRoom('BLOCK2');
    ana = _guest('A New Name', ADULT, ana.recoveryKey);
    await _join(bea, 'BLOCK2');
    await _hidden('BLOCK2');
    expect(ana.frames.join()).not.toContain(bea.displayName);
  });

  it('sends the new list to each socket of the blocker', async () => {
    await _start();
    _addRoom('BLOCK2');
    await _join(ana, 'BLOCK2');
    await _arrived(ana);
    _mark(ana);
    await _block(ana, { playerId: bea.id });
    await _until(() => _lists(ana).length === 2);
    expect(_lists(ana)).toEqual([_listOf([bea]), _listOf([bea])]);
  });

  it('counts although memory could not be loaded after the save', async () => {
    await _fillLobby(bea, ana);
    const save = _gate();
    db.held.player_blocks = save.promise;
    db.calls = [];
    const block = _post('block', ana, { playerId: bea.id }).then(({ body }) => body);
    await _until(() => db.calls.includes('player_blocks'));
    db.failing.add('player_safety');
    save.release();
    expect(await block).toEqual({ blocked: true });
    await _arrived(ana);
    expect(_namesFor(ana, bea)).toEqual([_appMade(bea)]);
  });

  it('is saved once when the button is pressed twice', async () => {
    await _fillLobby(bea, ana);
    await Promise.all([_block(ana, { playerId: bea.id }), _block(ana, { playerId: bea.id.toUpperCase() })]);
    expect(_blocksOf(ana)).toEqual([bea.id]);
  });

  it.each([['block', 'unblock'], ['unblock', 'block']])('ends in the last state when a slow %s is followed by a quick %s', async (first, last) => {
    await _fillLobby(bea, ana);
    if (first === 'unblock') await _block(ana, { playerId: bea.id });
    let release;
    db.held.player_blocks = new Promise(resolve => { release = resolve; });
    db.calls = [];
    const requests = [_post(first, ana, { playerId: bea.id }).then(({ body }) => body)];
    await _until(() => db.calls.includes('player_blocks'));
    delete db.held.player_blocks;
    requests.push(_post(last, ana, { playerId: bea.id }).then(({ body }) => body));
    setTimeout(release, 50);
    expect(await Promise.all(requests)).toEqual([{ blocked: first === 'block' }, { blocked: last === 'block' }]);
    expect(_blocksOf(ana)).toEqual(last === 'block' ? [bea.id] : []);
    expect([...policy.getPolicy(ana.id).blocked]).toEqual(_blocksOf(ana));
  });

  it('that cannot be saved changes nothing', async () => {
    await _fillLobby(bea, ana);
    db.failing.add('player_blocks');
    expect((await _post('block', ana, { playerId: bea.id }).expect(503)).body.code).toBe('safety_unavailable');
    await _arrived(ana);
    expect(_new(ana)).toEqual([]);
    expect(policy.getPolicy(ana.id).blocked.size).toBe(0);
    db.failing.clear();
    await _block(ana, { playerId: bea.id });
  });

  it('works while both are there although the room could not be recorded', async () => {
    // Without the retries, which would outlast this file.
    const { setTimeout: _wait } = global;
    const timers = jest.spyOn(global, 'setTimeout').mockImplementation((run, ms, ...rest) => ms === 1000 ? {} : _wait(run, ms, ...rest));
    db.failing.add('record_room_players');
    await _fillLobby(bea, ana, dan);
    timers.mockRestore();
    await _drop(bea);
    expect(db.room_players).toEqual([]);
    // A held seat counts as being there.
    await _block(ana, { playerId: bea.id });
    expect(_blocksOf(ana)).toEqual([bea.id]);
    expect((await _people(ana)).recent.map(({ playerId, roomCode }) => [playerId, roomCode]).sort())
      .toEqual([[bea.id, CODE], [dan.id, CODE]].sort());
  });
});

describe('who can be blocked', () => {
  it('nobody but a person the caller shared a room with, and the answer does not say why', async () => {
    await _fillLobby(ana, dan);
    const unknown = (await request(server).get('/api/nothing/here').expect(404)).body;
    const stranger = _guest('Stranger Typed');
    db.room_players.push({ room_id: randomUUID(), room_code: 'OTHER1', player_id: stranger.id, is_guest: true, display_name: stranger.displayName, last_seen_at: _ago(1) });
    _metBefore({ id: randomUUID(), displayName: 'Long Ago' }, 31);
    const longAgo = db.room_players.at(-1).player_id;
    const ids = [stranger.id, longAgo, ana.id, ana.id.toUpperCase(), 'bot_1700000000000_1', 'nonsense', '', 7, null, {}, [dan.id], undefined];
    for (const playerId of ids) {
      await _post('block', ana, { playerId }).expect(404, unknown);
      await _post('unblock', ana, { playerId }).expect(200, { blocked: false });
    }
    expect(db.player_blocks).toEqual([]);
    expect(policy.getPolicy(ana.id).blocked.size).toBe(0);
  });

  it('only a player with a token blocks anyone, and an ID in the body does not say who that is', async () => {
    await _fillLobby(bea, ana, dan);
    await _post('block', { token: 'nobody' }, { playerId: bea.id }).expect(401);
    await _block(dan, { playerId: bea.id, blockerId: ana.id, blocker_id: ana.id });
    expect(db.player_blocks.map(row => row.blocker_id)).toEqual([dan.id]);
  });

  it('an account by its name, whatever its case, and only when exactly one matches', async () => {
    const _account = displayName => ({ id: randomUUID(), display_name: displayName, avatar_id: null });
    const [odd, twin, twinToo] = [_account('A_c%'), _account('Same Name'), _account('same name')];
    db.user_profiles.push(odd, _account('Abcd'), twin, twinToo);
    await _block(ana, { username: ' beatrix TYPED ' });
    await _block(ana, { username: 'a_C%' });
    for (const username of ['Beatrix%', 'Beatrix_Typed', 'Beatrix*', 'Same Name', 'Nobody', ' ', '', 7, {}, null]) {
      await _post('block', ana, { username }).expect(404, { error: 'Not found' });
    }
    await _post('block', bea, { username: bea.displayName }).expect(404);
    expect(_blocksOf(ana)).toEqual([bea.id, odd.id]);
    expect(db.player_blocks.map(row => row.known_name)).toEqual([bea.displayName, generatedName(odd.id)]);
  });

  it('at most 500 people, and blocking one of them again is still fine', async () => {
    for (let i = 0; i < 500; i++) _saveBlock(ana, { id: randomUUID(), displayName: 'Someone' });
    _saveBlock(ana, dan);
    db.player_blocks.shift();
    await _fillLobby(bea, ana, dan);
    expect((await _post('block', ana, { playerId: bea.id }).expect(409)).body.code).toBe('block_limit');
    await _block(ana, { playerId: dan.id });
    expect(db.player_blocks).toHaveLength(500);
  });
});

describe('the lists of people', () => {
  it('name recent people as the caller sees them, one row each, newest first', async () => {
    _metBefore(bea, 3);
    _metBefore({ ...dan, displayName: 'Older Dan' }, 2);
    _metBefore({ id: randomUUID(), displayName: 'Long Ago' }, 31);
    await _fillLobby(ana, dan, cat);
    expect(await _people(ana)).toEqual({
      recent: [
        { playerId: expect.any(String), name: expect.any(String), roomCode: CODE, lastSeenAt: expect.any(String) },
        { playerId: expect.any(String), name: expect.any(String), roomCode: CODE, lastSeenAt: expect.any(String) },
        { playerId: bea.id, name: bea.displayName, roomCode: 'EARLY1', lastSeenAt: _nearly(3) },
      ],
      blocked: [],
    });
    const _names = async viewer => Object.fromEntries((await _people(viewer)).recent.map(({ playerId, name }) => [playerId, name]));
    expect(await _names(ana)).toEqual({ [dan.id]: dan.displayName, [cat.id]: cat.displayName, [bea.id]: bea.displayName });
    expect(await _names(cat)).toEqual({ [ana.id]: _appMade(ana), [dan.id]: _appMade(dan) });
    await _block(ana, { playerId: dan.id });
    expect((await _names(ana))[dan.id]).toBe(_appMade(dan));
  });

  it('are empty for someone who has met nobody', async () => {
    expect(await _people(ana)).toEqual({ recent: [], blocked: [] });
  });

  it('keep the name the blocker knew, unless a moderator removed it or the rules refuse it', async () => {
    const [removed, refused] = [{ id: randomUUID(), displayName: 'Removed Name' }, { id: randomUUID(), displayName: 'www.example.com' }];
    db.safety[removed.id] = { ...ADULT, removedNames: [textKey(removed.displayName)] };
    await _fillLobby(bea, ana);
    await _block(ana, { playerId: bea.id });
    db.user_profiles[0].display_name = 'Renamed Since';
    _saveBlock(ana, removed, { created_at: _ago(1) });
    _saveBlock(ana, refused, { created_at: _ago(2) });
    expect((await _people(ana)).blocked).toEqual([
      { playerId: bea.id, name: bea.displayName }, { playerId: removed.id, name: _appMade(removed) }, { playerId: refused.id, name: _appMade(refused) },
    ]);
  });

  it('never hold a typed name that a player under 18 could not see', async () => {
    await _fillLobby(bea, cat, dan);
    await _block(cat, { playerId: bea.id });
    await _block(cat, { username: bea.displayName });
    expect(db.player_blocks.map(row => row.known_name)).toEqual([_appMade(bea)]);
    // An answer that was cleared and given again can turn an adult into a teen.
    _saveBlock(cat, dan);
    const people = await _people(cat);
    expect(people.blocked.map(({ name }) => name).sort()).toEqual([_appMade(bea), _appMade(dan)].sort());
    expect(JSON.stringify(people)).not.toContain('Typed');
  });

  it('are not sent when the players could not be checked', async () => {
    _saveBlock(ana, bea);
    db.failing.add('player_safety');
    expect((await _send('get', 'people', ana).expect(503)).body.code).toBe('safety_unavailable');
  });
});

describe.each([['delta-v1', 'delta-v1'], ['older', undefined]])('a block in a game with %s sockets', (_kind, updates) => {
  it('renames the host for the blocker alone, and the game goes on', async () => {
    const everyone = [ana, bea, cat, dan];
    const gs = await _start(updates);
    _mark(...everyone);
    await _block(ana, { playerId: bea.id });
    await _checkTables(...everyone);
    expect(_nameIn(_shown(ana).players, bea)).toBe(_appMade(bea));
    if (updates) expect(_new(ana)).toEqual([_listOf([bea]), { type: 'game_delta', players: [{ playerId: bea.id, displayName: _appMade(bea) }] }]);
    expect(JSON.stringify(_new(ana))).not.toContain(bea.displayName);
    expect([bea, cat, dan].map(_new)).toEqual([[], [], []]);

    await _unblock(ana, bea);
    await _checkTables(...everyone);
    expect(_nameIn(_shown(ana).players, bea)).toBe(bea.displayName);
    expect([bea, cat, dan].map(_new)).toEqual([[], [], []]);

    await _block(ana, { playerId: bea.id });
    _mark(ana);
    const [card, wanted] = _cards(SUITS[0]);
    gs.hands.get(bea.id).add(card);
    gs.hands.get(bea.id).delete(wanted);
    gs.currentTurnPlayerId = bea.id;
    await gameServer.handleAskCard(CODE, bea.id, dan.id, wanted);
    await _checkTables(...everyone);
    expect(_shown(ana).state.lastMove).toContain(`${_appMade(bea)} asked`);
    expect(_shown(dan).state.lastMove).toContain(`${bea.displayName} asked`);
    expect(JSON.stringify(_new(ana))).not.toContain(bea.displayName);
  });

  it('changes the votes on the results screen too', async () => {
    const gs = await _start(updates);
    const [last] = SUITS;
    gs.declaredSuits = new Map(SUITS.slice(1).map(suit => [suit, { teamId: 1, declaredBy: bea.id }]));
    for (const { playerId } of gs.players) gs.hands.set(playerId, new Set(playerId === bea.id ? _cards(last) : []));
    gs.currentTurnPlayerId = bea.id;
    await gameServer.handleDeclare(CODE, bea.id, last, Object.fromEntries(_cards(last).map(card => [card, bea.id])));
    expect(gs.status).toBe('completed');
    await _until(() => rematches.hasRematch(CODE));
    await _arrived(ana, bea, cat, dan);
    const _votes = viewer => _new(viewer).filter(({ type }) => type === 'rematch_vote_update').map(({ playerVotes }) => _nameIn(playerVotes, bea));

    _mark(ana, bea, cat, dan);
    await _block(ana, { playerId: bea.id });
    await _arrived(ana, bea, cat, dan);
    expect(_votes(ana)).toEqual([_appMade(bea)]);
    await _unblock(ana, bea);
    await _arrived(ana, bea, cat, dan);
    expect(_votes(ana)).toEqual([_appMade(bea), bea.displayName]);
    expect([bea, cat, dan].map(_new)).toEqual([[], [], []]);
  });

  it('a new answer reaches the table at once, and the same answer again sends nothing', async () => {
    await _start(updates);
    _mark(ana, bea);
    const _register = answer => request(server).post('/api/auth/guest')
      .send({ displayName: _appMade(dan), recoveryKey: dan.recoveryKey, ...answer }).expect(201);
    await _register(ADULT);
    await _arrived(ana, bea);
    expect([ana, bea].map(_new)).toEqual([[], []]);
    await _register(TEEN);
    await _arrived(ana, bea);
    for (const viewer of [ana, bea]) expect(_nameIn(_shown(viewer).players, dan)).toBe(_appMade(dan));

    await _post('agree', bea, TEEN).expect(200);
    await _arrived(ana, bea);
    expect(_nameIn(_shown(ana).players, bea)).toBe(_appMade(bea));
    expect(_nameIn(_shown(bea).players, ana)).toBe(_appMade(ana));
  });
});

describe('signing in from a lobby', () => {
  it('brings the guest\'s blocks to the account, and hides the account from whoever blocked the guest and stayed', async () => {
    await _fillLobby(ana, cat, dan);
    await _block(ana, { playerId: dan.id });
    await _block(dan, { playerId: cat.id });
    // Bea has a seat of her own already, which must not save the check.
    await _join(bea);
    _signIn(dan);
    const { blockedPlayerIds } = await _until(() => _new(bea).find(({ type }) => type === 'connected'));
    expect(blockedPlayerIds).toEqual([cat.id]);
    expect([_blocksOf(bea), _blocksOf(dan)]).toEqual([[cat.id], [cat.id]]);
    expect(_blocksOf(ana).sort()).toEqual([bea.id, dan.id].sort());
  });

  it('never shows the account\'s typed name to a blocker who is connected the whole time', async () => {
    await _fillLobby(ana, cat, dan);
    await _block(ana, { playerId: dan.id });
    _signIn(dan);
    await _until(() => _new(bea).some(({ type }) => type === 'connected'));
    await _arrived(ana, bea);
    expect(_nameIn(_new(ana).at(-1).players, bea)).toBe(_appMade(bea));
    expect(ana.frames.join()).not.toContain(bea.displayName);
  });

  it('keeps an account visible that the blocker unblocked after an earlier sign-in', async () => {
    _saveBlock(ana, dan, { copied_to: [bea.id] });
    await _fillLobby(ana, dan);
    _signIn(dan);
    await _until(() => _new(bea).some(({ type }) => type === 'connected'));
    await _arrived(ana);
    expect(_nameIn(_new(ana).at(-1).players, bea)).toBe(bea.displayName);
    expect(_blocksOf(ana)).toEqual([dan.id]);
  });

  it.each(['merge_guest_safety', 'player_safety'])('waits when %s fails, and nobody\'s seat changes', async (name) => {
    await _fillLobby(ana, dan);
    await _block(ana, { playerId: dan.id });
    _mark(ana, dan);
    db.failing.add(name);
    _signIn(dan);
    expect(await bea.closed).toBe(4500);
    await _arrived(ana, dan);
    expect([ana, dan].map(_new)).toEqual([[], []]);
    expect([...lobby.roomClients.get(CODE).keys()]).toEqual([ana.id, dan.id]);

    db.failing.clear();
    _signIn(dan);
    await _until(() => _new(bea).some(({ type }) => type === 'connected'));
    await _arrived(ana);
    expect(_nameIn(_new(ana).at(-1).players, bea)).toBe(_appMade(bea));
  });

  it('does not seat an account whose guest is suspended', async () => {
    await _fillLobby(ana, dan);
    db.restrictions.push({ player: dan.id, kind: 'suspended', origin: 1 });
    _signIn(dan);
    expect(await bea.closed).toBe(4016);
  });
});

describe.each(['delta-v1', undefined])('a guest who signs in on another page and plays on (%s)', (updates) => {
  beforeEach(async () => {
    await _start(updates);
    await _block(ana, { playerId: dan.id });
    await _post('merge-guest', bea, { guestRecoveryKey: ana.recoveryKey }).expect(200);
    await _arrived(ana);
  });

  it('still has the first block after a second one', async () => {
    await _block(ana, { playerId: cat.id });
    await _arrived(ana);
    expect(_nameIn(_shown(ana).players, dan)).toBe(_appMade(dan));
    expect(_shown(ana).players).toEqual(_json(serializeForPlayer(getGame(CODE), ana.id)).players);
    expect([_blocksOf(ana), _blocksOf(bea)]).toEqual([[dan.id, cat.id], [dan.id]]);
  });

  it('still has the block after the lists of people', async () => {
    expect((await _people(ana)).blocked).toEqual([{ playerId: dan.id, name: dan.displayName }]);
    expect(policy.getPolicy(ana.id).blocked).toEqual(new Set([dan.id]));
    await _checkTables(ana);
  });

  it('still has the block after a restart', async () => {
    for (const { ws, closed } of [ana, bea, cat, dan]) {
      ws.terminate();
      await closed;
    }
    _stopGame();
    policy.dropIdlePolicies(new Set());
    const { players } = await _joinGame(ana, updates);
    expect(_nameIn(players, dan)).toBe(_appMade(dan));
  });
});

describe('merge-guest', () => {
  const _merge = guest => _post('merge-guest', bea, { guestRecoveryKey: guest.recoveryKey }).expect(200, { merged: true });

  it('is for accounts, with a key that a device could have made', async () => {
    await _post('merge-guest', ana, { guestRecoveryKey: dan.recoveryKey }).expect(403);
    for (const guestRecoveryKey of [undefined, null, 7, 'short', 'x'.repeat(129), `${'x'.repeat(40)}\u0000`]) {
      await _post('merge-guest', bea, { guestRecoveryKey }).expect(400);
    }
    expect(db.calls).not.toContain('merge_guest_safety');
  });

  it('sends no frame and changes nothing when there is nothing new', async () => {
    _saveBlock(ana, dan, { copied_to: [bea.id] });
    _saveBlock(bea, cat);
    await _fillLobby(bea, ana, dan);
    const before = _json([db.player_blocks, db.restrictions]);
    for (const guest of [{ recoveryKey: 'a key that nobody has ever played with' }, dan, dan]) {
      db.calls = [];
      await _merge(guest);
      expect(db.calls).toEqual(['merge_guest_safety', 'player_safety']);
    }
    await _arrived(bea, ana, dan);
    expect([bea, ana, dan].map(_new)).toEqual([[], [], []]);
    expect(_json([db.player_blocks, db.restrictions])).toEqual(before);
  });

  it('brings a suspension over later, and a lift on the account holds', async () => {
    await _merge(dan);
    db.restrictions.push({ player: dan.id, kind: 'suspended', origin: 1 });
    await _merge(dan);
    _addRoom();
    _open('room', bea);
    expect(await bea.closed).toBe(4016);

    db.restrictions.find(({ player }) => player === bea.id).lifted = true;
    await _merge(dan);
    await _join(bea);
  });

  it('brings a later block on the guest over at once, and tells only the blocker', async () => {
    await _merge(dan);
    await _fillLobby(bea, ana, dan);
    await _block(ana, { playerId: dan.id });
    await _arrived(ana);
    _mark(ana);
    await _merge(dan);
    await _arrived(bea, ana, dan);
    expect(_new(ana)).toEqual([_listOf([dan, bea]), expect.objectContaining({ type: 'room_players' })]);
    expect(_namesFor(ana, bea)).toEqual([_appMade(bea)]);
    expect([bea, dan].map(_new)).toEqual([[], []]);
  });

  it('brings the guest\'s own blocks over at once, and tells only the account', async () => {
    _saveBlock(dan, ana);
    await _fillLobby(bea, ana);
    await _merge(dan);
    await _arrived(bea, ana);
    expect(_new(bea)).toEqual([_listOf([ana]), expect.objectContaining({ type: 'room_players' })]);
    expect(_namesFor(bea, ana)).toEqual([_appMade(ana)]);
    expect(_new(ana)).toEqual([]);
  });

  it('shows everyone a name that was removed from the guest', async () => {
    await _fillLobby(bea, ana);
    db.safety[bea.id] = { ...ADULT, removedNames: [textKey(bea.displayName)] };
    await _merge(dan);
    await _arrived(ana);
    expect(_new(ana).map(({ players }) => _nameIn(players, bea))).toEqual([_appMade(bea)]);
  });

  it.each(['merge_guest_safety', 'player_safety'])('says so when %s fails', async (name) => {
    db.failing.add(name);
    expect((await _post('merge-guest', bea, { guestRecoveryKey: dan.recoveryKey }).expect(503)).body.code).toBe('safety_unavailable');
  });
});

describe('a block that crosses a sign-in', () => {
  const _startBlock = () => _post('block', ana, { playerId: dan.id }).then(({ body }) => body);
  const _merge = () => _post('merge-guest', bea, { guestRecoveryKey: dan.recoveryKey });

  /** Bea's socket has passed its check and waits for the room. */
  async function _waitForRoom(open) {
    const room = _gate();
    db.held.rooms = room.promise;
    db.calls = [];
    open();
    await _until(() => db.calls.includes('rooms'));
    delete db.held.rooms;
    return room.release;
  }

  /** Ana's block waits just before it is saved. */
  async function _waitForSave() {
    const save = _gate();
    db.held.player_blocks = save.promise;
    db.calls = [];
    const block = _startBlock();
    await _until(() => db.calls.includes('player_blocks'));
    delete db.held.player_blocks;
    return { block, release: save.release };
  }

  async function _checkHidden() {
    await _arrived(ana, bea);
    expect(_namesFor(ana, bea).at(-1)).toBe(_appMade(bea));
    expect([...policy.getPolicy(ana.id).blocked].sort()).toEqual([bea.id, dan.id].sort());
    expect(ana.frames.join()).not.toContain(bea.displayName);
  }

  async function _signInAgain() {
    expect([...lobby.roomClients.get(CODE).keys()]).toEqual([ana.id, dan.id]);
    _signIn(dan);
    await _until(() => _new(bea).some(({ type }) => type === 'connected'));
    await _checkHidden();
  }

  it('holds when it is saved between the merge and the seat', async () => {
    await _fillLobby(ana, dan);
    const release = await _waitForRoom(() => _signIn(dan));
    expect(await _startBlock()).toEqual({ blocked: true });
    release();
    expect(await bea.closed).toBe(4500);
    await _signInAgain();
  });

  it('does not count what else happens to the guest', async () => {
    await _fillLobby(ana, dan);
    await _startBlock();
    const release = await _waitForRoom(() => _signIn(dan));
    await _people(ana);
    await _people(dan);
    await _unblock(ana, dan);
    release();
    await _until(() => _new(bea).some(({ type }) => type === 'connected'));
  });

  it('leaves the crown with a guest host until the account has a seat', async () => {
    const room = await _fillLobby(ana, dan);
    Object.assign(room, { host_user_id: null, host_guest_id: dan.id });
    const release = await _waitForRoom(() => _signIn(dan));
    await _startBlock();
    release();
    expect(await bea.closed).toBe(4500);
    await _until(() => room.host_guest_id === dan.id && room.host_user_id === null);
    await _signInAgain();
    expect(room).toMatchObject({ host_user_id: bea.id, host_guest_id: null });
  });

  it.each(['before', 'after'])('holds when it starts %s the merge and is saved too late for the seat', async (when) => {
    await _fillLobby(ana, dan);
    let started;
    if (when === 'before') {
      started = await _waitForSave();
      _signIn(dan);
    } else {
      const release = await _waitForRoom(() => _signIn(dan));
      started = await _waitForSave();
      release();
    }
    expect(await bea.closed).toBe(4500);
    started.release();
    expect(await started.block).toEqual({ blocked: true });
    await _signInAgain();
  });

  it('does not hold up a sign-in when it is on someone else', async () => {
    await _fillLobby(ana, cat, dan);
    const release = await _waitForRoom(() => _signIn(dan));
    await _block(ana, { playerId: cat.id });
    release();
    await _until(() => _new(bea).some(({ type }) => type === 'connected'));
  });

  it('ends with both blocks when the answer to the save comes after the merge', async () => {
    await _fillLobby(ana, dan);
    const answer = _gate();
    db.late.player_blocks = answer.promise;
    const block = _startBlock();
    await _until(() => _blocksOf(ana).length);
    await _merge().expect(200);
    answer.release();
    expect(await block).toEqual({ blocked: true });
    await _arrived(ana);
    expect(_lists(ana).at(-1).blockedPlayerIds.sort()).toEqual([bea.id, dan.id].sort());
    await _join(bea);
    await _checkHidden();
  });

  it('ends with both blocks when the merge comes while the blocker is loaded again', async () => {
    await _fillLobby(ana, dan);
    const { block, release } = await _waitForSave();
    const answer = _gate();
    db.late.player_safety = answer.promise;
    release();
    await _until(() => !db.late.player_safety);
    await _merge().expect(200);
    answer.release();
    expect(await block).toEqual({ blocked: true });
    expect([...policy.getPolicy(ana.id).blocked].sort()).toEqual([bea.id, dan.id].sort());
    await _join(bea);
    await _checkHidden();
  });

  it.each(['the load after it fails', 'its answer is lost', 'it is saved after the request ended'])('is known when the account takes a seat although %s', async (what) => {
    await _fillLobby(ana, dan);
    await _startBlock();
    const { rpc } = db;
    if (what === 'its answer is lost') db.lost.add('merge_guest_safety');
    else if (what === 'the load after it fails') db.failing.add('player_safety');
    else db.failing.add('merge_guest_safety');
    await _merge().expect(503);
    db.failing.clear();
    if (what === 'it is saved after the request ended') {
      await _send('get', 'me', bea).expect(200);
      await rpc('merge_guest_safety', { p_guest_id: dan.id, p_account_id: bea.id });
    }
    await _arrived(ana);
    _mark(ana);
    await _join(bea);
    await _checkHidden();
    expect(_lists(ana)).toEqual([_listOf([dan, bea])]);
  });

  it('is known when the account signs in although its own answer was lost', async () => {
    await _fillLobby(ana, dan);
    db.lost.add('player_blocks');
    await _post('block', ana, { playerId: dan.id }).expect(503);
    _signIn(dan);
    await _until(() => _new(bea).some(({ type }) => type === 'connected'));
    await _arrived(ana);
    expect(_namesFor(ana, bea).at(-1)).toBe(_appMade(bea));
    expect(ana.frames.join()).not.toContain(bea.displayName);
  });

  it('is copied by a second merge when it was being saved during the first', async () => {
    await _fillLobby(ana, dan);
    const { block, release } = await _waitForSave();
    const answer = _gate();
    db.late.merge_guest_safety = answer.promise;
    const merge = _merge().then(({ status }) => status);
    await _until(() => !db.late.merge_guest_safety);
    release();
    await block;
    expect(_blocksOf(ana)).toEqual([dan.id]);
    db.calls = [];
    answer.release();
    expect(await merge).toBe(200);
    expect(db.calls.filter(name => name === 'merge_guest_safety')).toHaveLength(1);
    await _arrived(ana);
    expect(_lists(ana).at(-1)).toEqual(_listOf([dan, bea]));
  });
});

describe('taking a seat', () => {
  /** A block that the database has and memory does not. */
  function _saveUnseen(blocker, blocked) {
    _saveBlock(blocker, blocked);
    expect(policy.getPolicy(blocker.id).blocked.has(blocked.id)).toBe(false);
  }

  it('asks who blocked the player, and tells only them', async () => {
    await _fillLobby(ana, cat, dan);
    _saveUnseen(ana, bea);
    _saveBlock(_guest('Someone Elsewhere'), bea);
    await _join(bea);
    await _arrived(ana, cat, dan);
    expect(_lists(ana)).toEqual([_listOf([bea])]);
    expect(ana.frames.join()).not.toContain(bea.displayName);
    for (const viewer of [cat, dan]) expect(_lists(viewer)).toEqual([]);
    expect(_namesFor(dan, bea)).toEqual([bea.displayName]);
  });

  it('hides whom the player blocked', async () => {
    await _fillLobby(bea, dan);
    _saveBlock(ana, bea);
    expect((await _join(ana)).blockedPlayerIds).toEqual([bea.id]);
    await _arrived(ana);
    expect(_namesFor(ana, bea)).toEqual([_appMade(bea)]);
  });

  it('covers a blocker who sits down between the question and the seat', async () => {
    _addRoom();
    const room = _gate();
    db.held.rooms = room.promise;
    _open('room', ana);
    await _until(() => db.calls.includes('rooms'));
    _saveUnseen(ana, bea);
    db.calls = [];
    _open('room', bea);
    await _until(() => db.calls.includes('player_blocks'));
    expect(lobby.roomClients.size).toBe(0);
    room.release();
    await _until(() => [ana, bea].every(player => _new(player).some(({ type }) => type === 'connected')));
    await _arrived(ana);
    expect(_namesFor(ana, bea).at(-1)).toBe(_appMade(bea));
    expect(ana.frames.join()).not.toContain(bea.displayName);
  });

  it('also reaches a blocker who is in memory without a seat', async () => {
    _addRoom();
    await _people(ana);
    _saveUnseen(ana, bea);
    await _join(bea);
    expect(policy.getPolicy(ana.id).blocked).toEqual(new Set([bea.id]));
  });

  it('tells a blocker in another room only what memory lacked', async () => {
    _addRoom('OTHER1');
    _addRoom();
    await _join(ana, 'OTHER1');
    _saveUnseen(ana, bea);
    await _join(bea);
    await _arrived(ana);
    expect(_lists(ana)).toEqual([_listOf([bea])]);
  });

  it.each(['me', 'people', null])('tells the blocker’s app also when memory has the block already (after /%s)', async (path) => {
    const eve = _guest('Everlasting Typed');
    await _fillLobby(ana, cat, dan);
    await _block(ana, { playerId: dan.id });
    await _drop(dan);
    db.lost.add('merge_guest_safety');
    await _post('merge-guest', bea, { guestRecoveryKey: dan.recoveryKey }).expect(503);
    // An ordinary load, by the blocker or by anyone who sees them in a list.
    if (path) await _send('get', path, path === 'me' ? ana : cat).expect(200);
    expect(policy.getPolicy(ana.id).blocked.has(bea.id)).toBe(Boolean(path));
    await _arrived(ana, cat);
    _mark(ana, cat);
    await _join(bea);
    await _join(eve);
    await _arrived(ana, cat, bea);
    expect(_lists(ana)).toEqual([_listOf([dan, bea])]);
    expect(ana.frames.join()).not.toContain(bea.displayName);
    for (const other of [cat, bea, eve]) expect(_lists(other)).toEqual([]);
  });

  it('sends nothing to a blocker who is somewhere else, or when the player gets no seat', async () => {
    _addRoom('OTHER1');
    const room = _addRoom();
    _saveBlock(ana, bea);
    _saveBlock(dan, bea);
    await _join(ana, 'OTHER1');
    await _join(dan);
    await _arrived(ana, dan);
    _mark(ana, dan);
    room.status = 'cancelled';
    _open('room', bea);
    expect(await bea.closed).toBe(4005);
    await _arrived(ana, dan);
    expect([ana, dan].map(_new)).toEqual([[], []]);
    room.status = 'waiting';
    await _join(bea);
    await _arrived(ana, dan);
    expect(_new(ana)).toEqual([]);
    expect(_lists(dan)).toEqual([_listOf([bea])]);
  });

  it('sends nothing to a blocker at the same table when the player is refused by another room', async () => {
    _addRoom('OTHER1');
    _addRoom(CODE, { status: 'cancelled' });
    _saveBlock(ana, bea);
    for (const player of [ana, bea]) await _join(player, 'OTHER1');
    await _arrived(ana);
    _mark(ana);
    _open('room', bea);
    expect(await bea.closed).toBe(4005);
    await _arrived(ana);
    expect(_new(ana)).toEqual([]);
  });

  it('covers a blocker whose first load read too early', async () => {
    _addRoom();
    _saveBlock(ana, dan);
    const answer = _gate();
    db.late.player_safety = answer.promise;
    _open('room', ana);
    await _until(() => db.calls.includes('player_safety') && !db.late.player_safety);
    await _post('merge-guest', bea, { guestRecoveryKey: dan.recoveryKey }).expect(200);
    await _join(bea);
    answer.release();
    const { blockedPlayerIds } = await _until(() => _new(ana).find(({ type }) => type === 'connected'));
    expect(blockedPlayerIds.sort()).toEqual([bea.id, dan.id].sort());
    await _arrived(ana);
    expect(ana.frames.join()).not.toContain(bea.displayName);
  });

  it('waits when that cannot be read, and nobody else notices', async () => {
    await _fillLobby(ana, dan);
    db.failing.add('player_blocks');
    _open('room', bea);
    expect(await bea.closed).toBe(4500);
    await _arrived(ana, dan);
    expect([ana, dan].map(_new)).toEqual([[], []]);
    db.failing.clear();
    await _join(bea);
  });

  it('asks nothing for a player whose seat is held', async () => {
    await _fillLobby(ana, bea);
    await _drop(bea);
    db.failing.add('player_blocks').add('player_safety');
    db.calls = [];
    await _join(bea);
    expect(db.calls).not.toContain('player_blocks');
    expect(db.calls).not.toContain('player_safety');
  });

  it('waits for nobody who signs in elsewhere', async () => {
    await _fillLobby(bea, dan);
    _addRoom('OTHER1');
    const { rpc } = db;
    const answer = _gate();
    let asked = [];
    db.rpc = (name, args) => {
      if (name !== 'player_safety') return rpc(name, args);
      asked.push(args.p_player_ids);
      if (!args.p_player_ids.includes(bea.id)) return rpc(name, args);
      const reply = answer.promise.then(() => rpc(name, args));
      return Object.assign(reply, { abortSignal: () => reply });
    };
    _signIn(dan);
    await _until(() => asked.length);
    asked = [];
    await _join(cat, 'OTHER1');
    await _send('get', 'me', cat).expect(200);
    await _people(cat);
    expect(asked).toEqual([[cat.id], [cat.id], [cat.id]]);
  });
});

describe('a new name of an account', () => {
  it('sends the lobby again', async () => {
    await _fillLobby(bea, ana);
    db.safety[bea.id] = { ...ADULT, removedNames: [textKey(bea.displayName)] };
    await _post('name', bea, { displayName: 'Another Name' }).expect(200);
    await _arrived(ana);
    expect(_new(ana).map(({ players }) => _nameIn(players, bea))).toEqual([_appMade(bea)]);
  });
});

describe('the records', () => {
  it('hold everyone who joined a lobby or was dealt in', async () => {
    const waiting = await _fillLobby(bea, ana);
    const _recorded = ({ id }) => db.room_players.filter(row => row.room_id === id).map(row => [row.room_code, row.player_id, row.is_guest, row.display_name]);
    expect(_recorded(waiting)).toEqual([[CODE, bea.id, false, bea.displayName], [CODE, ana.id, true, ana.displayName]]);
    await _drop(ana);
    await _drop(bea);
    lobby._resetRoomState();
    db.rooms = [];
    await _start();
    expect(_recorded(db.rooms[0])).toEqual([ana, cat, bea, dan].map(({ id, displayName }) => [CODE, id, id !== bea.id, displayName]));
  });

  it('are tried three times in the background, without keeping the process alive', async () => {
    const timers = jest.spyOn(global, 'setTimeout').mockImplementation((run) => {
      const timer = { unref: jest.fn() };
      queueMicrotask(run);
      return timer;
    });
    db.failing.add('record_room_players');
    expect(recordRoomPlayers(db, { roomId: randomUUID(), roomCode: CODE }, [{ playerId: ana.id, isGuest: true, displayName: ana.displayName }])).toBeUndefined();
    for (let i = 0; i < 30; i++) await null;
    const { results } = timers.mock;
    timers.mockRestore();
    expect(db.calls).toEqual(Array(3).fill('record_room_players'));
    expect(results).toHaveLength(2);
    for (const { value } of results) expect(value.unref).toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(console.warn.mock.calls)).not.toContain(ana.displayName);
  });

  it('say which rooms two players shared, the newest first', async () => {
    const early = _metBefore(bea, 3);
    _metBefore(bea, 31, 'TOOOLD');
    const room = await _fillLobby(bea, ana);
    const shared = await sharedRooms(db, ana.id, bea.id);
    expect(shared.map(({ roomId, roomCode, name }) => ({ roomId, roomCode, name }))).toEqual([
      { roomId: room.id, roomCode: CODE, name: bea.displayName }, { roomId: early.room_id, roomCode: 'EARLY1', name: bea.displayName },
    ]);
    expect(shared.map(({ lastSeenAt }) => lastSeenAt)).toEqual([_nearly(0), early.last_seen_at]);
    expect(await sharedRooms(db, dan.id, bea.id)).toEqual([]);
    expect(await resolveTarget(db, ana.id, { playerId: bea.id })).toEqual({ playerId: bea.id, isGuest: false, name: bea.displayName });
    expect(await resolveTarget(db, bea.id, { playerId: ana.id })).toEqual({ playerId: ana.id, isGuest: true, name: ana.displayName });
  });
});

describe('players in use', () => {
  it('are everyone in a lobby, held seats too, and every person in a game in memory', async () => {
    expect(live.playersInUse()).toEqual(new Set([ana, cat, dan].map(({ id }) => id)));
    await _fillLobby(bea, ana);
    // From here on only a seat counts.
    guests._clearStore();
    await _drop(ana);
    expect(live.playersInUse()).toEqual(new Set([bea.id, ana.id]));
    await _drop(bea);
    expect(live.playersInUse()).toEqual(new Set([bea.id, ana.id]));
    lobby._resetRoomState();
    db.rooms = [];
    const gs = await _start();
    Object.assign(gs.players[3], { abandoned: true, isBot: true });
    gs.status = 'completed';
    expect(live.playersInUse()).toEqual(new Set([ana, bea, cat, dan].map(({ id }) => id)));
  });
});

/** A time this many days ago, give or take the length of a test. */
function _nearly(days) {
  return { asymmetricMatch: value => Math.abs(Date.parse(value) - (Date.now() - days * DAY)) < 60_000 };
}
