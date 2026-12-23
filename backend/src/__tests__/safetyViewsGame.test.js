'use strict';

const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { _setSupabaseClient } = require('../db/supabase');
const { fillWithBots } = require('../game/botFiller');
const gameServer = require('../game/gameSocketServer');
const { serializeForPlayer } = require('../game/gameState');
const { _clearAll, getConnection, getGame } = require('../game/gameStore');
const { allHalfSuitIds, buildHalfSuitMap } = require('../game/halfSuits');
const rematches = require('../game/rematchStore');
const { generatedName } = require('../safety/names');
const policy = require('../safety/policy');
const { RULES_VERSION } = require('../safety/rules');
const { textKey } = require('../safety/textRules');
const guests = require('../sessions/guestSessionStore');

const CODE = 'VIEWS2';
const VARIANT = 'remove_7s';
const GENERATION = 'bbbbbbbb-1111-4111-8111-111111111111';
const LINE = 'You will never guess';
const CLIP = 'aaaaaaaa-1111-4111-8111-111111111111';
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const TEEN = { ageGroup: '13_to_17', rulesVersion: RULES_VERSION };
const SUITS = allHalfSuitIds();
const SPARE = SUITS.at(-1);
const _cards = suit => buildHalfSuitMap(VARIANT).get(suit);
const _all = (suit, { id }) => Object.fromEntries(_cards(suit).map(card => [card, id]));

/** Only Bea has an account, because the lines of a guest go to nobody. */
const bea = { id: '22222222-2222-4222-8222-222222222222', token: 'account-token', displayName: 'Beatrix Typed' };
const BEAS = [bea.displayName, LINE, `https://media.example/custom-taunts/${bea.id}/${CLIP}.wav`];
const server = http.createServer();
let port, db, sockets, ana, cat, dan;

const _json = value => JSON.parse(JSON.stringify(value));

/** Saves games the way the real database functions do, and serves Bea's profile and line. */
function _database() {
  const saved = {
    rooms: [], game_taunt_snapshots: [], safety: { [bea.id]: ADULT }, user_profiles: [{ id: bea.id, display_name: bea.displayName, avatar_id: 'avatar-3' }],
    user_avatar_taunts: [{ user_id: bea.id, avatar_id: 'avatar-3', outcome: 'given', slot: 0, text: LINE, audio_path: `${bea.id}/${CLIP}.wav` }],
  };

  async function _call(name, args) {
    if (name === 'player_safety') {
      return { data: Object.fromEntries(args.p_player_ids.map(id => [id, { ...NOTHING_SAVED, ...saved.safety[id] }])), error: null };
    }
    if (name === 'capture_game_taunts') {
      saved.game_taunt_snapshots.push({ room_id: args.p_room_id, generation: args.p_generation, recordings: _json(args.p_recordings) });
      return { data: _json(args.p_recordings), error: null };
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
    return Object.assign(reply, { abortSignal: () => reply });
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
      in: (column, values) => { filters.push(row => values.includes(row[column])); return query; },
      update: (values) => { changes = values; return query; },
      maybeSingle: async () => ({ data: (await run()).data[0] ?? null, error: null }),
      then: (resolve, reject) => run().then(resolve, reject),
    };
    for (const method of ['select', 'or', 'not', 'is', 'order', 'range', 'abortSignal']) query[method] = () => query;
    return query;
  };
  saved.storage = { from: () => ({ getPublicUrl: path => ({ data: { publicUrl: `https://media.example/custom-taunts/${path}` } }) }) };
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
    if (probe()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out');
}

/** Opens the game page of this player. Every frame they ever got stays in `player.frames`. */
async function _join(player, updates, token = player.token) {
  const query = new URLSearchParams({ token, ...(player.recoveryKey && { guestRecoveryKey: player.recoveryKey }), ...(updates && { updates }) });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/game/${CODE}?${query}`);
  sockets.push(ws);
  player.ws = ws;
  player.frames ??= [];
  const before = player.frames.length;
  ws.on('message', data => player.frames.push(String(data)));
  await _until(() => player.frames.slice(before).some(frame => frame.startsWith('{"type":"game_init"')));
}

async function _leave(player) {
  player.ws.terminate();
  await _until(() => !getConnection(CODE, player.id));
  gameServer._cancelSeatHold(CODE, player.id);
}

/** Everything sent so far has arrived once the answer to a ping is back. */
async function _arrived(...players) {
  await Promise.all(players.map(({ ws }) => {
    const pong = once(ws, 'pong');
    ws.ping();
    return pong;
  }));
}

/** What the page shows after these frames, worked out the way the page does it. */
function _shown({ frames }) {
  let players, state;
  for (const frame of frames.map(JSON.parse)) {
    if (frame.type === 'game_init') ({ players, gameState: state } = frame);
    if (frame.type === 'game_players') players = frame.players;
    if (frame.type === 'game_state') state = frame.state;
    if (frame.type !== 'game_delta') continue;
    state = { ...state, ...frame.state };
    if (state.askHandoffFrom === null) delete state.askHandoffFrom;
    players = players.map((player) => {
      const next = { ...player, ...frame.players?.find(({ playerId }) => playerId === player.playerId) };
      if (next.customTaunts === null) delete next.customTaunts;
      return next;
    });
  }
  return { players, state };
}

/** The table without the names and lines, which must be the same for everyone. */
function _facts({ players, state: { lastMove, ...state } }) {
  return { state, players: players.map(({ displayName, customTaunts, ...seat }) => seat) };
}

async function _checkTables(...viewers) {
  await _arrived(...viewers);
  const gs = getGame(CODE);
  for (const viewer of viewers) {
    const { players, gameState } = _json(serializeForPlayer(gs, viewer.id));
    expect(_shown(viewer)).toEqual({ players, state: gameState });
    expect(_facts(_shown(viewer))).toEqual(_facts(_shown(viewers[0])));
  }
}

function _types({ frames }) {
  return new Set(frames.map(frame => JSON.parse(frame).type));
}

function _expectHidden(viewer, secrets) {
  for (const secret of secrets) expect(viewer.frames.filter(frame => frame.includes(secret))).toEqual([]);
}

/** Ana and Bea are one team with a bot, Cat and Dan the other. */
async function _start() {
  db.rooms = [{ id: 'room-views', code: CODE, status: 'starting', memory_hints_enabled: true, voice_enabled: false, game_updates: [] }];
  const people = [ana, cat, bea, dan].map(({ id, displayName, recoveryKey }, seatIndex) => ({
    seatIndex, playerId: id, displayName, avatarId: 'avatar-3', teamId: 1 + seatIndex % 2, isBot: false, isGuest: id !== bea.id,
    ...(recoveryKey && { guestRecoveryKey: recoveryKey }),
  }));
  await policy.loadPolicies(db, [ana, cat, bea, dan].map(({ id, token }) => ({ playerId: id, answer: guests.getGuestSession(token)?.answer })));
  await gameServer.startGame({
    roomCode: CODE, roomId: 'room-views', generation: GENERATION, variant: VARIANT, playerCount: 6, hostPlayerId: ana.id,
    seats: [...people, ...fillWithBots(6, new Map(people.map(seat => [seat.seatIndex, seat])))],
  }, db);
  await _until(() => _seat(bea).customTaunts);
  return getGame(CODE);
}

function _seat({ id }) {
  return getGame(CODE).players.find(({ playerId }) => playerId === id);
}

/** Gives these cards, and one card of the last half-suit to everyone whose ID is not in `out`. */
function _give(turn, holdings, out = []) {
  const gs = getGame(CODE);
  for (const [i, { playerId }] of gs.players.entries()) {
    const spare = out.includes(playerId) ? [] : [_cards(SPARE)[i]];
    gs.hands.set(playerId, new Set([...spare, ...(holdings[playerId] ?? [])]));
  }
  gs.currentTurnPlayerId = turn.id;
}

function _stopGames() {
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
  gameServer.attachGameSocketServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
});

beforeEach(() => {
  policy._setTestDefault(null);
  for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
  sockets = [];
  db = _database();
  _setSupabaseClient(db);
  ana = _guest('Anastasia Typed', ADULT);
  cat = _guest(generatedName('a name Cat picked'), TEEN);
  dan = _guest('Dandelion Typed', ADULT);
  delete bea.frames;
});

afterEach(async () => {
  const closed = sockets.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => once(ws, 'close'));
  for (const ws of sockets) ws.terminate();
  await Promise.all(closed);
  _stopGames();
  guests._clearStore();
  policy.dropIdlePolicies(new Set());
  _setSupabaseClient(null);
  jest.restoreAllMocks();
});

afterAll(() => new Promise(done => server.close(done)));

describe.each([['delta-v1', 'delta-v1'], ['older', undefined]])('with %s sockets', (_kind, updates) => {
  it('a whole game, its results and the rematch hide Bea from the blocker and the teen, and change nothing else', async () => {
    const everyone = [ana, bea, cat, dan];
    db.safety[ana.id] = { blocked: [bea.id] };
    let gs = await _start();
    for (const player of everyone) await _join(player, updates);
    const [first, second, third, fourth, fifth] = SUITS;

    _give(dan, { [dan.id]: [_cards(first)[0]], [bea.id]: [_cards(first)[1]] });
    await gameServer.handleAskCard(CODE, dan.id, bea.id, _cards(first)[1]);
    await _checkTables(...everyone);
    gameServer._cancelAskHandoff(gs);
    await gameServer.handleAskCard(CODE, dan.id, bea.id, _cards(first)[2]);
    await _checkTables(...everyone);
    gameServer._cancelAskHandoff(gs);

    _give(bea, { [bea.id]: _cards(first) });
    await gameServer.handleDeclare(CODE, bea.id, first, _all(first, bea));
    await _checkTables(...everyone);
    _give(bea, { [bea.id]: _cards(second).slice(1), [dan.id]: _cards(second).slice(0, 1) });
    await gameServer.handleDeclare(CODE, bea.id, second, _all(second, bea));
    await _checkTables(...everyone);
    _give(bea, { [bea.id]: _cards(third).slice(1) });
    gameServer.handlePartialSelection(CODE, bea.id, 'declare', third);
    await gameServer.executeTimedOutTurn(CODE, bea.id);
    await _checkTables(...everyone);

    _give(bea, { [ana.id]: _cards(fourth).slice(0, 3), [bea.id]: _cards(fourth).slice(3) }, [ana.id]);
    await gameServer.handleDeclare(CODE, bea.id, fourth, {
      ..._all(fourth, ana), ...Object.fromEntries(_cards(fourth).slice(3).map(card => [card, bea.id])),
    });
    await _checkTables(...everyone);
    _give(bea, { [bea.id]: _cards(fifth) }, [ana.id, bea.id]);
    await gameServer.handleDeclare(CODE, bea.id, fifth, _all(fifth, bea));
    await _checkTables(...everyone);

    await _leave(bea);
    gameServer._startReconnectWindow(gs, _seat(bea));
    await _checkTables(ana, cat, dan);
    await _join(bea, updates);
    await _checkTables(...everyone);
    await _leave(bea);
    Object.assign(_seat(bea), { isBot: true, botReplacedAt: Date.now() });
    await _join(bea, updates);
    await _checkTables(...everyone);

    gs.declaredSuits = new Map(SUITS.slice(0, -1).map(suit => [suit, { teamId: 1, declaredBy: bea.id }]));
    _give(bea, { [bea.id]: _cards(SPARE) }, gs.players.map(({ playerId }) => playerId));
    await gameServer.handleDeclare(CODE, bea.id, SPARE, _all(SPARE, bea));
    expect(gs.status).toBe('completed');
    await _checkTables(...everyone);

    for (const player of [ana, cat, dan]) {
      const seen = player.frames.length;
      await _leave(player);
      await _join(player, updates);
      await _arrived(player);
      expect(player.frames.slice(seen).map(frame => JSON.parse(frame).type)).toContain('rematch_vote_update');
    }
    for (const { id } of [cat, ana]) await gameServer.handleRematchVote(CODE, id, true, null);
    await gameServer.handleRematchInitiate(CODE, ana.id, rematches.getVoteSummary(CODE).roundId, getConnection(CODE, ana.id));
    expect(getGame(CODE)).not.toBe(gs);
    gs = getGame(CODE);
    await _until(() => _seat(bea).customTaunts);
    await _checkTables(...everyone);

    const sent = ['game_init', 'ask_result', 'declaration_result', 'declarationFailed', 'bot_takeover', 'player_eliminated', 'player_disconnected',
      'player_reconnected', 'seat_reclaimed', 'game_over', 'rematch_vote_update', 'rematch_starting',
      ...(updates ? ['game_delta'] : ['game_state', 'game_players'])];
    for (const viewer of [ana, cat, dan]) expect([..._types(viewer)]).toEqual(expect.arrayContaining(sent));
    const prompt = ana.frames.map(JSON.parse).find(({ type }) => type === 'choose_turn_recipient_prompt');
    expect(prompt.eligibleTeammates).toContainEqual({ playerId: bea.id, displayName: generatedName(bea.id) });

    _expectHidden(ana, BEAS);
    _expectHidden(cat, [...BEAS, ana.displayName, dan.displayName]);
    for (const secret of [...BEAS, ana.displayName]) expect(dan.frames.some(frame => frame.includes(secret))).toBe(true);
    for (const type of ['ask_result', 'declaration_result', 'declarationFailed', 'player_eliminated', 'player_reconnected', 'seat_reclaimed', 'rematch_vote_update']) {
      const named = viewer => viewer.frames.filter(frame => JSON.parse(frame).type === type);
      expect(named(dan).some(frame => frame.includes(bea.displayName))).toBe(true);
      for (const viewer of [ana, cat]) expect(named(viewer).some(frame => frame.includes(generatedName(bea.id)))).toBe(true);
    }
    expect(everyone.flatMap(({ frames }) => frames).filter(frame => /"(agreed|adult|ageGroup|answer)"/.test(frame))).toEqual([]);
    for (const viewer of [bea, cat, dan]) expect(viewer.frames.join()).not.toContain('"blockedPlayerIds":["');
  });

  it('a block in the middle of a game, at a table with both kinds, renames Bea and takes her lines from the blocker only', async () => {
    const otherKind = updates ? undefined : 'delta-v1';
    const everyone = [ana, bea, cat, dan];
    const gs = await _start();
    for (const player of [ana, bea]) await _join(player, updates);
    for (const player of [cat, dan]) await _join(player, otherKind);
    await _arrived(...everyone);
    expect(_shown(ana).players[2]).toMatchObject({ displayName: bea.displayName, customTaunts: { given: [{ text: LINE }] } });
    const seen = ana.frames.length;

    policy.setBlocked(ana.id, bea.id, true);
    gameServer.broadcastStateUpdate(gs);
    await _checkTables(...everyone);
    expect(_shown(ana).players[2].displayName).toBe(generatedName(bea.id));
    expect(_shown(ana).players[2]).not.toHaveProperty('customTaunts');
    if (updates) {
      expect(ana.frames.slice(seen).map(JSON.parse)).toEqual([
        { type: 'game_delta', players: [{ playerId: bea.id, displayName: generatedName(bea.id), customTaunts: null }] },
      ]);
    }

    await _leave(ana);
    await _join(ana, otherKind);
    const back = ana.frames.length;
    _give(dan, {});
    gameServer.broadcastStateUpdate(gs);
    await _checkTables(...everyone);
    const tableFrames = ana.frames.slice(back).map(frame => JSON.parse(frame).type).filter(type => /^game_(delta|state|players)$/.test(type));
    expect(tableFrames).toEqual(otherKind ? ['game_delta'] : ['game_state', 'game_players']);
    _expectHidden({ frames: ana.frames.slice(seen) }, BEAS);
    expect(_shown(dan).players[2]).toMatchObject({ displayName: bea.displayName, customTaunts: { given: [{ text: LINE }] } });
  });

  it('guests who come back after a restart with only a recovery key see what they saw before', async () => {
    db.safety[ana.id] = { blocked: [bea.id] };
    const gs = await _start();
    for (const player of [ana, cat, dan]) await _join(player, updates);
    _give(dan, { [dan.id]: [_cards(SUITS[0])[0]], [bea.id]: [_cards(SUITS[0])[1]] });
    await gameServer.handleAskCard(CODE, dan.id, bea.id, _cards(SUITS[0])[1]);
    await _arrived(ana, cat, dan);
    const _seen = (viewer) => {
      const { players, state } = _shown(viewer);
      return { lastMove: state.lastMove, seats: players.map(({ displayName, customTaunts }) => ({ displayName, customTaunts })) };
    };
    const before = [ana, cat, dan].map(_seen);
    expect(before[0].lastMove).toContain(generatedName(bea.id));

    for (const { ws } of [ana, cat, dan]) ws.terminate();
    await _until(() => ![ana, cat, dan].some(({ id }) => getConnection(CODE, id)));
    _stopGames();
    guests._clearStore();
    policy.dropIdlePolicies(new Set());
    for (const player of [ana, cat, dan]) await _join(player, updates, 'a token from before the restart');

    expect(getGame(CODE)).not.toBe(gs);
    await _until(() => _shown(dan).players[2].customTaunts);
    await _checkTables(ana, cat, dan);
    expect([ana, cat, dan].map(_seen)).toEqual(before);
    _expectHidden(ana, BEAS);
    _expectHidden(cat, [...BEAS, ana.displayName, dan.displayName]);
  });
});

it('the first save after a restart no longer holds a line that was removed', async () => {
  const gs = await _start();
  await _join(dan);
  _give(dan, { [dan.id]: [_cards(SUITS[0])[0]], [bea.id]: [_cards(SUITS[0])[1]] });
  await gameServer.handleAskCard(CODE, dan.id, bea.id, _cards(SUITS[0])[1]);
  expect(JSON.stringify(db.rooms)).toContain(LINE);

  await _leave(dan);
  _stopGames();
  policy.dropIdlePolicies(new Set());
  db.game_taunt_snapshots = [];
  db.safety[bea.id] = { ...ADULT, removedLines: [{ lineId: CLIP, textKey: textKey(LINE) }] };
  await _join(dan);
  expect(getGame(CODE)).not.toBe(gs);
  for (const removed of [LINE, CLIP]) expect(JSON.stringify(db.rooms)).not.toContain(removed);
});
