'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { attachPlayerSockets } = require('../index');
const { _setSupabaseClient } = require('../db/supabase');
const { fillWithBots } = require('../game/botFiller');
const gameServer = require('../game/gameSocketServer');
const { _clearAll, getGame } = require('../game/gameStore');
const pendingRematches = require('../game/pendingRematchStore');
const live = require('../safety/live');
const policy = require('../safety/policy');
const { cleanUpSafety } = require('../safety/records');
const { RULES_VERSION } = require('../safety/rules');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');
const { safetyDatabase } = require('./helpers/safetyDatabase');

const CODE = 'SWEEP1';
const DAY = 24 * 60 * 60 * 1000;
const ADULT = { ageGroup: 'adult', rulesVersion: RULES_VERSION };
const PURGE = 'purge_player_safety';
const bea = { id: '22222222-2222-4222-8222-222222222222', token: 'token-of-bea', displayName: 'Beatrix Typed' };
const cem = { id: '33333333-3333-4333-8333-333333333333', token: 'token-of-cem', displayName: 'Cemal Typed' };

const server = http.createServer();
let port, db, sockets;

const _isKnown = ({ id }) => policy.getPolicy(id).ageGroup === 'adult';
const _purges = () => db.calls.filter(name => name === PURGE).length;

function _guest(displayName) {
  const recoveryKey = `recovery-key-of-${displayName}-on-this-test-device`;
  const { token, session } = guests.createGuestSession(displayName, null, recoveryKey, { ...ADULT, answeredAt: Date.now() });
  return { id: session.sessionId, token, displayName, recoveryKey, isGuest: true };
}

async function _load(...players) {
  await policy.loadPolicies(db, players.map(({ id, token }) => ({ playerId: id, answer: guests.getGuestSession(token)?.answer })));
}

function _hold(name) {
  let release;
  db.held[name] = new Promise(resolve => { release = resolve; });
  return () => {
    delete db.held[name];
    release();
  };
}

async function _until(probe) {
  const deadline = Date.now() + 5000;
  while (!await probe()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function _open(route, { token, recoveryKey }, options) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${route}/${CODE}?${new URLSearchParams({ token, ...(recoveryKey && { guestRecoveryKey: recoveryKey }), ...options })}`);
  const socket = { ws, frames: [] };
  ws.on('message', data => socket.frames.push(JSON.parse(data)));
  socket.first = async (type) => {
    await _until(() => socket.frames.some(frame => frame.type === type) || ws.readyState === WebSocket.CLOSED);
    return socket.frames.find(frame => frame.type === type);
  };
  sockets.push(ws);
  return socket;
}

function _addRoom(status) {
  const room = {
    id: randomUUID(), code: CODE, status, player_count: 6, card_removal_variant: 'remove_7s', is_matchmaking: false,
    host_user_id: bea.id, host_guest_id: null, memory_hints_enabled: true, voice_enabled: false, game_updates: [],
  };
  db.rooms = [room];
  return room;
}

function _startGame(...people) {
  const { id: roomId } = _addRoom('starting');
  const seats = people.map(({ id, displayName, recoveryKey, isGuest = false }, seatIndex) => ({
    seatIndex, playerId: id, displayName, avatarId: 'avatar-3', teamId: 1 + seatIndex % 2, isBot: false, isGuest,
    ...(recoveryKey && { guestRecoveryKey: recoveryKey }),
  }));
  return gameServer.startGame({
    roomCode: CODE, roomId, generation: randomUUID(), variant: 'remove_7s', playerCount: 6, hostPlayerId: people[0].id,
    seats: [...seats, ...fillWithBots(6, new Map(seats.map(seat => [seat.seatIndex, seat])))],
  }, db);
}

function _stopGame() {
  gameServer._cancelAskHandoff(getGame(CODE));
  gameServer.cancelTurnTimer(CODE);
  gameServer.cancelBotTimer(CODE);
  gameServer._clearAllSeatHolds();
  gameServer._clearAllReconnectWindows();
  _clearAll();
}

beforeAll(async () => {
  attachPlayerSockets(server);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  ({ port } = server.address());
});

afterAll(() => new Promise(resolve => {
  server.closeAllConnections();
  server.close(resolve);
}));

beforeEach(() => {
  for (const method of ['info', 'log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});
  policy._setTestDefault(null);
  policy.dropIdlePolicies(new Set());
  db = safetyDatabase({ [bea.token]: bea.id, [cem.token]: cem.id });
  db.safety = { [bea.id]: ADULT, [cem.id]: ADULT };
  db.user_profiles = [bea, cem].map(({ id, displayName }) => ({ id, display_name: displayName, avatar_id: 'avatar-3' }));
  _setSupabaseClient(db);
  sockets = [];
});

afterEach(async () => {
  const closed = sockets.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => once(ws, 'close'));
  for (const ws of sockets) ws.terminate();
  await Promise.all(closed);
  await _until(() => !lobby.roomClients.size);
  _stopGame();
  lobby._resetRoomState();
  pendingRematches._clearAll();
  guests._clearStore();
  _setSupabaseClient(null);
  jest.restoreAllMocks();
});

describe('the sweep keeps the policy of', () => {
  it('a player whose join still waits for the room, so that they get the seat', async () => {
    _addRoom('waiting');
    const release = _hold('rooms');
    const socket = _open('room', bea);
    await _until(() => db.calls.includes('rooms'));
    await cleanUpSafety(db);
    release();
    expect(await socket.first('connected')).toMatchObject({ userId: bea.id });
    socket.ws.terminate();
    await _until(() => !lobby.roomClients.size);
    lobby._resetRoomState();
    await cleanUpSafety(db);
    expect(_isKnown(bea)).toBe(false);
  });

  it('a guest who is signing in, also when their session ends meanwhile, and of their account', async () => {
    const ana = _guest('Anastasia Typed');
    await _load(ana);
    const room = _addRoom('waiting');
    Object.assign(room, { host_user_id: null, host_guest_id: ana.id });
    const finishMerge = _hold('merge_guest_safety');
    const findBlockers = _hold('player_blocks');
    const socket = _open('room', bea, { resumeGuest: 1 });
    socket.ws.once('open', () => socket.ws.send(JSON.stringify({ guestToken: ana.token })));
    await _until(() => db.calls.includes('merge_guest_safety'));
    guests.deleteGuestSession(ana.token);
    await cleanUpSafety(db);
    expect(_isKnown(ana)).toBe(true);
    finishMerge();
    await _until(() => db.calls.includes('player_blocks'));
    await cleanUpSafety(db);
    expect([ana, bea].filter(_isKnown)).toHaveLength(2);
    findBlockers();
    expect(await socket.first('connected')).toMatchObject({ userId: bea.id });
  });

  it('everyone in a game that is being restored, also a guest without a session', async () => {
    const ana = _guest('Anastasia Typed');
    const dan = _guest('Dandelion Typed');
    await _load(bea, ana, dan);
    await _startGame(bea, ana, dan);
    await _until(() => db.room_players.length === 3);
    _stopGame();
    guests._clearStore();
    policy.dropIdlePolicies(new Set());

    const release = _hold('save_game_update');
    db.calls = [];
    const socket = _open('game', bea);
    await _until(() => db.calls.includes('save_game_update'));
    await cleanUpSafety(db);
    release();
    const { players } = await socket.first('game_init');
    expect(players.slice(0, 3).map(({ displayName }) => displayName)).toEqual([bea, ana, dan].map(({ displayName }) => displayName));
    expect([bea, ana, dan].filter(_isKnown)).toHaveLength(3);
  });

  it('everyone in a game that is being dealt', async () => {
    await _load(bea, cem);
    const release = _hold('save_game_update');
    const started = _startGame(bea, cem);
    await _until(() => db.calls.includes('save_game_update'));
    await cleanUpSafety(db);
    release();
    await started;
    expect([bea, cem].filter(_isKnown)).toHaveLength(2);
  });

  it('nobody in a game that could not be dealt', async () => {
    await _load(bea, cem);
    db.failing.save_game_update = new Error('save_game_update is down');
    await expect(_startGame(bea, cem)).rejects.toThrow();
    await cleanUpSafety(db);
    expect([bea, cem].filter(_isKnown)).toEqual([]);
  });

  it('nobody in a game that could not be restored', async () => {
    await _load(bea, cem);
    await _startGame(bea, cem);
    _stopGame();
    db.failing.save_game_update = new Error('save_game_update is down');
    const socket = _open('game', bea);
    await _until(() => socket.ws.readyState === WebSocket.CLOSED);
    expect(getGame(CODE)).toBeFalsy();
    expect(_isKnown(cem)).toBe(true);
    await cleanUpSafety(db);
    expect([bea, cem].filter(_isKnown)).toEqual([]);
  });

  it('every seat of a finished game in memory, also of a player who left it', async () => {
    await _load(bea, cem);
    const gs = await _startGame(bea, cem);
    gs.status = 'completed';
    Object.assign(gs.players[1], { abandoned: true, isBot: true });
    await cleanUpSafety(db);
    expect([bea, cem].filter(_isKnown)).toHaveLength(2);
    _stopGame();
    await cleanUpSafety(db);
    expect([bea, cem].filter(_isKnown)).toEqual([]);
  });

  it('a player in the lobby, and one whose seat is held', async () => {
    _addRoom('waiting');
    const sockets = [_open('room', bea), _open('room', cem)];
    for (const socket of sockets) await socket.first('connected');
    sockets[1].ws.terminate();
    await _until(() => !lobby.roomClients.get(CODE).has(cem.id));
    await cleanUpSafety(db);
    expect([bea, cem].filter(_isKnown)).toHaveLength(2);
  });

  it('the players of a planned rematch', async () => {
    await _load(bea, cem);
    pendingRematches.setPendingRematch(CODE, { players: [{ playerId: bea.id, isBot: false }], variant: 'remove_7s', playerCount: 6 });
    await cleanUpSafety(db);
    expect([bea, cem].map(_isKnown)).toEqual([true, false]);
  });

  it('a guest with a live session who is in no room', async () => {
    const [ana, dan, eve] = ['Anastasia', 'Dandelion', 'Evergreen'].map(_guest);
    await _load(ana, dan, eve);
    guests.deleteGuestSession(dan.token);
    guests.getGuestSession(eve.token).expiresAt = Date.now() - 1;
    await cleanUpSafety(db);
    expect([ana, dan, eve].map(_isKnown)).toEqual([true, false, false]);
  });
});

describe('the purge', () => {
  let now = Date.now();

  beforeEach(() => {
    now += 10 * DAY;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  it('runs at most once a day', async () => {
    await cleanUpSafety(db);
    now += DAY - 1;
    await cleanUpSafety(db);
    expect(_purges()).toBe(1);
    now += 1;
    await cleanUpSafety(db);
    expect(_purges()).toBe(2);
  });

  it('is logged when it fails, and runs again with the next sweep', async () => {
    db.failing[PURGE] = new Error('purge is down');
    await expect(cleanUpSafety(db)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[safety]'), 'purge is down');
    db.failing = {};
    await cleanUpSafety(db);
    await cleanUpSafety(db);
    expect(_purges()).toBe(2);
  });
});

it('the server starts and answers although its first purge fails', async () => {
  const calls = [];
  const database = http.createServer((req, res) => {
    calls.push(req.url);
    req.resume();
    res.writeHead(req.url.endsWith(PURGE) ? 500 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url.endsWith(PURGE) ? { message: 'purge is down' } : []));
  }).listen(0, '127.0.0.1');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await Promise.all([once(database, 'listening'), once(probe, 'listening')]);
  const freePort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  // Outside the backend folder, so no local .env can point this server at a real database.
  const child = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    cwd: os.tmpdir(), stdio: 'ignore',
    env: {
      ...process.env, PORT: String(freePort), SUPABASE_URL: `http://127.0.0.1:${database.address().port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test', SUPABASE_ANON_KEY: 'test', GAME_SAVE_DATABASE_URL: '', RESEND_API_KEY: '', SAFETY_ALERT_FROM: '',
    },
  });
  try {
    await _until(() => calls.some(url => url.endsWith(PURGE)));
    await _until(() => fetch(`http://127.0.0.1:${freePort}/health`).then(({ ok }) => ok, () => false));
    expect(child.exitCode).toBeNull();
    child.kill('SIGTERM');
    expect(await once(child, 'exit')).toEqual([0, null]);
  } finally {
    child.kill('SIGKILL');
    database.closeAllConnections();
    database.close();
  }
}, 15_000);
