'use strict';

const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { _setSupabaseClient } = require('../db/supabase');
const game = require('../game/gameSocketServer');
const store = require('../game/gameStore');
const rematches = require('../game/pendingRematchStore');
const guests = require('../sessions/guestSessionStore');
const lobby = require('../ws/roomSocketServer');

const CODE = 'ACCT01';
const ACCOUNT = '7f3fd87a-d63a-4f16-b969-1a375facbc35';
const AUTH = '/auth/v1/user';
const PROFILE = '/rest/v1/user_profiles';
const ROOMS = '/rest/v1/rooms';

function _deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

describe('signed-in socket admission through the Supabase SDK', () => {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const server = http.createServer();
  const clients = [];
  let roomServer, gameServer, port, held, authStatus, paths;

  function _connect(route, guestToken) {
    const code = route === 'room' ? 'LOBB01' : CODE;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${route}/${code}?token=test-account${guestToken ? '&resumeGuest=1' : ''}`);
    if (guestToken) ws.once('open', () => ws.send(JSON.stringify({ guestToken })));
    clients.push(ws);
    const opened = once(ws, 'open');
    const closed = once(ws, 'close').then(([code]) => code);
    const admitted = _deferred();
    ws.on('message', bytes => {
      const message = JSON.parse(bytes);
      if (message.type === (route === 'room' ? 'connected' : 'game_init')) admitted.resolve(message);
    });
    return { ws, opened, admitted: admitted.promise, closed };
  }

  function _hold(pathname) {
    const gate = { pathname, started: _deferred(), released: _deferred() };
    held = gate;
    return gate;
  }

  async function _fetch(input, options) {
    const pathname = new URL(input).pathname;
    paths.push(pathname);
    if (held?.pathname === pathname) {
      const gate = held;
      held = null;
      gate.started.resolve(options.signal);
      await gate.released.promise;
    }
    if (pathname === AUTH) return Response.json(authStatus === 200 ? { id: ACCOUNT, user_metadata: {} } : { message: 'Auth unavailable' }, { status: authStatus });
    if (pathname === PROFILE) return Response.json([{ display_name: 'Member', avatar_id: null }]);
    if (pathname === ROOMS) return Response.json([{ code: CODE, status: 'waiting', player_count: 6, host_user_id: ACCOUNT, is_matchmaking: false }]);
    if (/\/rpc\/(merge_guest_safety|record_room_players)$/.test(pathname)) return Response.json(null);
    throw Error('Unexpected test request ' + pathname);
  }

  function _deal() {
    const seats = Array.from({ length: 6 }, (_, seatIndex) => ({
      seatIndex, playerId: seatIndex === 0 ? ACCOUNT : 'other-' + seatIndex, displayName: 'Seat ' + seatIndex,
      avatarId: null, teamId: 1 + seatIndex % 2, isBot: false, isGuest: false,
    }));
    game.createGame({ roomCode: CODE, roomId: 'test-room', playerCount: 6, variant: 'remove_7s', seats });
  }

  beforeAll(async () => {
    process.env.SUPABASE_URL = 'http://127.0.0.1:1';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only';
    _setSupabaseClient(null);
    roomServer = lobby.attachRoomSocketServer(server);
    gameServer = game.attachGameSocketServer(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
  });

  beforeEach(() => {
    held = null;
    authStatus = 200;
    paths = [];
    jest.spyOn(global, 'fetch').mockImplementation(_fetch);
    _deal();
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(ws => {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = once(ws, 'close');
      ws.terminate();
      return closed;
    }));
    game.cancelTurnTimer(CODE);
    game._clearAllSeatHolds();
    game._clearAllReconnectWindows();
    game._clearAllRematchGatherings();
    rematches.clearPendingRematch('LOBB01');
    lobby._resetRoomState();
    store._clearAll();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    roomServer.close();
    gameServer.close();
    await new Promise(done => server.close(done));
    _setSupabaseClient(null);
    if (url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = url;
    if (key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = key;
  });

  test.each(['room', 'game'])('%s retries a transient Auth failure and stops for invalid credentials', async route => {
    authStatus = 503;
    expect(await _connect(route).closed).toBe(4500);
    authStatus = 401;
    expect(await _connect(route).closed).toBe(4001);
    authStatus = 200;
    const message = await _connect(route).admitted;
    expect(message.userId ?? message.myPlayerId).toBe(ACCOUNT);
  });

  test.each(['room', 'game'])('%s aborts SDK Auth at the deadline and profile fetch on close', async route => {
    const original = global.setTimeout;
    let expire;
    jest.spyOn(global, 'setTimeout').mockImplementation((run, ms, ...args) => {
      if (ms === 10_000) expire = run;
      return original(run, ms, ...args);
    });
    const auth = _hold(AUTH);
    const old = _connect(route);
    const authSignal = await auth.started.promise;
    expire();
    expect(authSignal.aborted).toBe(true);
    expect(await old.closed).toBe(4500);
    const current = _connect(route);
    await current.admitted;
    auth.released.resolve();
    const profile = _hold(PROFILE);
    const abandoned = _connect(route);
    const profileSignal = await profile.started.promise;
    const cancelled = once(profileSignal, 'abort');
    await abandoned.opened;
    abandoned.ws.close();
    await cancelled;
    profile.released.resolve();
    await abandoned.closed;
    expect(paths.filter(p => p === PROFILE)).toHaveLength(2);
    expect(current.ws.readyState).toBe(WebSocket.OPEN);
  });

  test('admitting an account with its invited guest token completes the lobby gathering', async () => {
    const { session, token } = guests.createGuestSession('Guest');
    const players = [{ playerId: session.sessionId, isGuest: true, isBot: false, teamId: 2, seatIndex: 1 }];
    rematches.setPendingRematch('LOBB01', { players, playerCount: 6 });
    game._startRematchGatheringCountdown('LOBB01', players);

    const account = _connect('room', token);
    expect((await account.admitted).userId).toBe(ACCOUNT);
    expect(rematches.getPendingRematch('LOBB01').players).toMatchObject([{ playerId: ACCOUNT, teamId: 2 }]);
    expect(game._rematchGatheringState.has('LOBB01')).toBe(false);
  });

  test('a late game Auth response cannot displace a newer confirmed account seat', async () => {
    const auth = _hold(AUTH);
    const older = _connect('game');
    await auth.started.promise;
    const newer = _connect('game');
    await newer.admitted;
    const owner = store.getConnection(CODE, ACCOUNT);
    auth.released.resolve();
    expect(await older.closed).toBe(4006);
    expect(store.getConnection(CODE, ACCOUNT)).toBe(owner);
    expect(newer.ws.readyState).toBe(WebSocket.OPEN);
  });

  test('closing during a cold game read aborts the SDK request and keeps the fresh seat', async () => {
    store.deleteGame(CODE);
    const snapshot = _hold(ROOMS);
    const abandoned = _connect('game');
    const signal = await snapshot.started.promise;
    const cancelled = once(signal, 'abort');
    await abandoned.opened;
    abandoned.ws.close();
    await cancelled;
    _deal();
    const fresh = _connect('game');
    await fresh.admitted;
    snapshot.released.resolve();
    await abandoned.closed;
    expect(fresh.ws.readyState).toBe(WebSocket.OPEN);
    expect(store.getConnection(CODE, ACCOUNT)).toBeDefined();
  });
});
