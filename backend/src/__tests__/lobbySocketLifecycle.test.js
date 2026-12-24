'use strict';

/**
 * Lobby socket lifecycle at the WebSocket layer (real ws clients against the
 * attached room socket server):
 *
 * 1. A close that arrives late from a replaced socket must not unregister the
 *    lobby the same player has since rejoined.
 * 2. A socket that closes while the handler awaits the room row is not
 *    registered, and does not evict the player's live socket.
 * 4. Every join and leave is logged with the room size.
 * 5. The host flag comes from the room row, and a reconnecting player keeps
 *    the crown they hold in the lobby.
 * 6. In a private room the host transfer timer runs exactly while no
 *    connected player is flagged host.
 */

const http      = require('http');
const request = require('supertest');
const WebSocket = require('ws');
const { once } = require('node:events');
const { _setSupabaseClient } = require('../db/supabase');
const guests = require('../sessions/guestSessionStore');
const room = require('../ws/roomSocketServer');
const rateLimiter = require('../ws/rateLimiter');
const rematches = require('../game/pendingRematchStore');
const gameServer = require('../game/gameSocketServer');
const app = require('../index');

const ROOM_CODE = 'LOBBY1';
const MEMBER_TOKEN = 'registered-member-token';
const MEMBER_ID    = 'registered-member-id';
const MEMBER_TWO_TOKEN = 'second-registered-member-token';
const ROOM_ROW  = {
  id: 'room-id-lobby1', code: ROOM_CODE, host_user_id: null, status: 'waiting',
  player_count: 6, is_matchmaking: false, voice_enabled: false,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(cond, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(5);
  }
  return false;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

describe('lobby socket lifecycle', () => {
  let httpServer, port, wss, logSpy, supabase;
  let hostToken, hostId, friendToken;
  let lookups = 0;
  let chain;
  const rewardRpc = jest.fn();
  let memberProfile = null;
  let nextLookup = null;
  const sockets = [];

  function connect(token, code = ROOM_CODE, guestToken) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/room/${code}?token=${token}${guestToken ? '&resumeGuest=1' : ''}`);
    if (guestToken) ws.once('open', () => ws.send(JSON.stringify({ guestToken })));
    const client = { ws, messages: [] };
    ws.on('message', (d) => client.messages.push(JSON.parse(d.toString())));
    ws.on('error', () => {});
    sockets.push(ws);
    return client;
  }

  const has = (client, type) => client.messages.some((m) => m.type === type);
  const received = (client, type) => until(() => has(client, type));
  const players = (client) => {
    const snapshots = client.messages.filter((m) => m.type === 'room_players');
    return snapshots.length ? snapshots[snapshots.length - 1].players : [];
  };
  const reconnecting = (client) => client.messages.filter((m) => m.type === 'room_players').pop()?.reconnecting;
  const hostFlags = (client) => Object.fromEntries(players(client).map((p) => [p.displayName, p.isHost]));
  const serveRow = (row) => { nextLookup = () => Promise.resolve({ data: row, error: null }); };
  const roster = (client) => {
    const snapshots = client.messages.filter((m) => m.type === 'room_players');
    return snapshots.length ? snapshots[snapshots.length - 1].players.map((p) => p.displayName) : null;
  };

  beforeAll((done) => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    chain = {};
    chain.select      = jest.fn(() => chain);
    chain.eq          = jest.fn(() => chain);
    chain.abortSignal  = jest.fn(() => chain);
    chain.update      = jest.fn(() => chain);
    chain.in          = jest.fn(() => chain);
    chain.order       = jest.fn(async () => ({ data: [] }));
    chain.then        = resolve => resolve({ data: [ROOM_ROW] });
    chain.maybeSingle = jest.fn(() => {
      lookups += 1;
      return nextLookup ? nextLookup() : Promise.resolve({ data: ROOM_ROW, error: null });
    });
    supabase = {
      rpc: (name, args) => name === 'reward_progress' ? rewardRpc(name, args)
        : { abortSignal: async () => ({ data: null, error: null }) },
      from: jest.fn(table => table === 'user_profiles'
        ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: memberProfile }) }) }) }
        : chain),
      auth: {
        getUser: jest.fn(async (token) => {
          const user = {
            [MEMBER_TOKEN]: { id: MEMBER_ID, user_metadata: { display_name: 'Member' } },
            [MEMBER_TWO_TOKEN]: { id: 'member-two', user_metadata: { display_name: 'Member Two' } },
          }[token];
          return { data: { user: user ?? null }, error: user ? null : 'no-user' };
        }),
      },
    };
    _setSupabaseClient(supabase);

    const host   = guests.createGuestSession('Host');
    hostToken    = host.token;
    hostId       = host.session.sessionId;
    friendToken  = guests.createGuestSession('Friend').token;
    ROOM_ROW.host_guest_id = hostId;

    room._setSupabaseClientFactory(() => supabase);

    httpServer = http.createServer(app);
    wss = room.attachRoomSocketServer(httpServer);
    httpServer.listen(0, () => {
      port = httpServer.address().port;
      done();
    });
  });

  afterEach(async () => {
    memberProfile = null;
    rewardRpc.mockReset();
    nextLookup = null;
    for (const ws of sockets.splice(0)) ws.terminate();
    await until(() => wss.clients.size === 0);
    room._resetRoomState();
    rematches.clearPendingRematch(ROOM_CODE);
    jest.useRealTimers();
    chain.update.mockReset().mockReturnValue(chain);
    logSpy.mockClear();
  });

  afterAll((done) => {
    logSpy.mockRestore();
    wss.close();
    httpServer.close(done);
  });

  const join = token => request(httpServer).post(`/api/rooms/${ROOM_CODE}/join`).set('Authorization', `Bearer ${token}`);

  function _mockHostUpdate(row, afterCommit) {
    chain.update.mockImplementationOnce(changes => {
      const filters = {};
      const query = {
        eq(column, value) { filters[column] = value; return query; },
        select() { return query; },
        async maybeSingle() {
          if (!Object.entries(filters).every(([column, value]) => row[column] === value)) return { data: null };
          Object.assign(row, changes);
          await afterCommit?.();
          return { data: { code: row.code } };
        },
      };
      return query;
    });
  }

  async function _fillLobby(count) {
    serveRow({ ...ROOM_ROW, player_count: count });
    const tokens = [hostToken, MEMBER_TOKEN];
    while (tokens.length < count) tokens.push(guests.createGuestSession('Seat ' + tokens.length).token);
    const clients = tokens.map(token => connect(token));
    expect(await until(() => clients.every(client => has(client, 'connected')))).toBe(true);
    return clients;
  }

  it('keeps the guest host’s team and crown when they sign in at a full table', async () => {
    const [host] = await _fillLobby(6);
    const seat = room.getRoomPlayers(ROOM_CODE).find(player => player.isHost);
    const account = connect(MEMBER_TWO_TOKEN, ROOM_CODE, hostToken);
    expect(await received(account, 'room_players')).toBe(true);
    expect(await received(host, 'closing')).toBe(true);
    expect(host.messages).toContainEqual({ type: 'closing', code: 4013, reason: 'Continue in the tab where you signed in' });
    expect(players(account)).toHaveLength(6);
    expect(players(account).filter(player => player.isHost)).toEqual([
      expect.objectContaining({ userId: 'member-two', teamId: seat.teamId, isGuest: false }),
    ]);
    expect(chain.update).toHaveBeenCalledWith({ host_guest_id: null, host_user_id: 'member-two' });
    expect(chain.eq).toHaveBeenCalledWith('host_guest_id', hostId);
  });

  it('keeps the current host when another guest signs in after disconnecting', async () => {
    memberProfile = { display_name: 'Member', avatar_id: 'avatar-11' };
    const host = connect(hostToken);
    await received(host, 'connected');
    const { token: guestToken } = guests.createGuestSession('Guest', 'avatar-7');
    const friend = connect(guestToken);
    await received(friend, 'room_players');
    const seat = players(friend).find(player => !player.isHost);
    friend.ws.close();
    await once(friend.ws, 'close');
    const account = connect(MEMBER_TWO_TOKEN, ROOM_CODE, guestToken);
    expect(await received(account, 'room_players')).toBe(true);
    expect(players(account)).toHaveLength(2);
    expect(players(account)).toContainEqual(expect.objectContaining({ userId: 'member-two', teamId: seat.teamId, avatarId: 'avatar-7', isHost: false }));
    expect(players(account).filter(player => player.isHost)).toEqual([expect.objectContaining({ userId: hostId })]);
    expect(chain.update).not.toHaveBeenCalled();
  });

  it('reserves the lobby avatar while a signed-in player reconnects with a new nickname', async () => {
    memberProfile = { display_name: 'Original', avatar_id: 'avatar-4' };
    const host = connect(hostToken);
    expect(await received(host, 'connected')).toBe(true);
    const member = connect(MEMBER_TOKEN);
    expect(await received(member, 'connected')).toBe(true);
    member.ws.send(JSON.stringify({ type: 'set_avatar', avatarId: 'avatar-8' }));
    expect(await until(() => players(host).some(player => player.avatarId === 'avatar-8'))).toBe(true);
    member.ws.close();
    expect(await until(() => players(host).length === 1)).toBe(true);

    host.ws.send(JSON.stringify({ type: 'set_avatar', avatarId: 'avatar-8' }));
    expect(await received(host, 'error')).toBe(true);
    const newcomer = connect(guests.createGuestSession('Newcomer', 'avatar-8').token);
    expect(await received(newcomer, 'room_players')).toBe(true);
    expect(players(newcomer).find(player => player.displayName === 'Newcomer').avatarId).not.toBe('avatar-8');

    memberProfile.display_name = 'Renamed';
    const renamed = connect(MEMBER_TOKEN);
    expect(await received(renamed, 'room_players')).toBe(true);
    expect(players(renamed)).toContainEqual(expect.objectContaining({ userId: MEMBER_ID, displayName: 'Renamed', avatarId: 'avatar-8' }));
  });

  it.each([false, true])('keeps the guest host when the account closes during the write (lost response %s)', async lostResponse => {
    const row = { ...ROOM_ROW };
    serveRow(row);
    const guest = connect(hostToken);
    expect(await received(guest, 'connected')).toBe(true);
    const gate = deferred();
    _mockHostUpdate(row, async () => {
      await gate.promise;
      if (lostResponse) throw new Error('Connection lost after commit');
    });
    _mockHostUpdate(row);
    const account = connect(MEMBER_TOKEN, ROOM_CODE, hostToken);
    expect(await until(() => row.host_user_id === MEMBER_ID)).toBe(true);
    account.ws.terminate();
    expect(await until(() => wss.clients.size === 1)).toBe(true);
    gate.resolve();
    expect(await until(() => row.host_guest_id === hostId)).toBe(true);
    expect(row.host_user_id).toBeNull();
    expect(room.getRoomPlayers(ROOM_CODE)).toEqual([expect.objectContaining({ userId: hostId, isHost: true })]);
    expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
    expect(has(guest, 'closing')).toBe(false);

    _mockHostUpdate(row);
    const retry = connect(MEMBER_TOKEN, ROOM_CODE, hostToken);
    expect(await received(retry, 'room_players')).toBe(true);
    expect(row).toMatchObject({ host_guest_id: null, host_user_id: MEMBER_ID });
    expect(players(retry)).toEqual([expect.objectContaining({ userId: MEMBER_ID, isHost: true })]);
  });

  it('keeps a concurrently elected host when the account handoff is cancelled', async () => {
    const row = { ...ROOM_ROW };
    serveRow(row);
    const guest = connect(hostToken);
    const friend = connect(friendToken);
    expect(await until(() => players(friend).length === 2)).toBe(true);
    const friendId = players(friend).find(player => player.displayName === 'Friend').userId;
    const gate = deferred();
    _mockHostUpdate(row, () => gate.promise);
    _mockHostUpdate(row);
    const account = connect(MEMBER_TOKEN, ROOM_CODE, hostToken);
    expect(await until(() => row.host_user_id === MEMBER_ID)).toBe(true);
    account.ws.terminate();
    expect(await until(() => wss.clients.size === 2)).toBe(true);
    Object.assign(row, { host_user_id: null, host_guest_id: friendId });
    gate.resolve();
    expect(await until(() => players(guest).find(player => player.isHost)?.userId === friendId)).toBe(true);
    expect(row.host_guest_id).toBe(friendId);
    expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
  });

  it.each([6, 8])('reserves dropped host and member seats until they can rejoin and start at %i players', async count => {
    const [host, member] = await _fillLobby(count);
    const original = room.getRoomPlayers(ROOM_CODE);
    const memberTeam = original.find(player => player.userId === MEMBER_ID).teamId;
    member.ws.terminate();
    expect(await until(() => room.getRoomPlayers(ROOM_CODE).length === count - 1)).toBe(true);

    const opponent = original.find(player => player.teamId !== memberTeam && !player.isHost);
    host.ws.send(JSON.stringify({ type: 'reassign_team', targetId: opponent.userId, teamId: memberTeam }));
    expect(await received(host, 'error')).toBe(true);
    expect(host.messages.find(message => message.type === 'error').message).toContain('is full');
    host.ws.terminate();
    expect(await until(() => room.getRoomPlayers(ROOM_CODE).length === count - 2)).toBe(true);

    expect((await join(friendToken)).status).toBe(409);
    expect((await once(connect(friendToken).ws, 'close'))[0]).toBe(4009);
    expect((await join(hostToken)).status).toBe(200);
    expect((await join(MEMBER_TOKEN)).status).toBe(200);
    const returningHost = connect(hostToken);
    const returningMember = connect(MEMBER_TOKEN);
    expect(await received(returningMember, 'connected')).toBe(true);
    expect(await until(() => players(returningHost).length === count)).toBe(true);
    expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
    for (const { userId, teamId, isHost } of original) {
      expect(players(returningHost)).toContainEqual(expect.objectContaining({ userId, teamId, isHost }));
    }

    room._setGameServer({ startGame: jest.fn() });
    returningHost.ws.send(JSON.stringify({ type: 'start_game' }));
    expect(await received(returningHost, 'lobby-starting')).toBe(true);
    const { seats, botsAdded } = returningHost.messages.find(message => message.type === 'lobby-starting');
    expect(botsAdded).toEqual([]);
    expect(seats.map(seat => seat.playerId).sort()).toEqual(original.map(player => player.userId).sort());
  });

  it('keeps holds in each room and releases them on expiry, kick or abandonment', async () => {
    jest.useFakeTimers({ advanceTimers: true, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const [host, member] = await _fillLobby(6);
    member.ws.close(1000);
    expect(await until(() => room.getRoomPlayers(ROOM_CODE).length === 5)).toBe(true);
    const otherCode = 'OTHER1';
    const other = connect(MEMBER_TOKEN, otherCode);
    expect(await received(other, 'connected')).toBe(true);
    other.ws.terminate();
    expect(await until(() => room.recentlyLeftLobby(MEMBER_ID, otherCode))).toBe(true);
    expect((await join(friendToken)).status).toBe(409);

    expect(reconnecting(host)).toEqual([expect.objectContaining({ userId: MEMBER_ID })]);
    await jest.advanceTimersByTimeAsync(room.HOST_RECONNECT_WINDOW_MS);
    expect(await until(() => reconnecting(host).length === 0)).toBe(true);
    expect((await join(friendToken)).status).toBe(200);
    const friend = connect(friendToken);
    expect(await received(friend, 'connected')).toBe(true);
    expect((await join(MEMBER_TOKEN)).status).toBe(409);
    const friendId = friend.messages.find(message => message.type === 'connected').userId;
    friend.ws.terminate();
    expect(await until(() => room.getRoomPlayers(ROOM_CODE).length === 5)).toBe(true);
    const fromHome = token => request(httpServer).post('/api/rooms/return')
      .set('Authorization', `Bearer ${token}`).send({ codes: [ROOM_CODE] });
    expect((await fromHome(MEMBER_TOKEN)).body.room).toBeNull();
    expect((await fromHome(friendToken)).body.room).toEqual({ code: ROOM_CODE, destination: 'lobby' });
    const returningFriend = connect(friendToken);
    expect(await received(returningFriend, 'connected')).toBe(true);
    host.ws.send(JSON.stringify({ type: 'kick_player', targetId: friendId }));
    expect((await once(returningFriend.ws, 'close'))[0]).toBe(4010);
    expect((await join(friendToken)).status).toBe(403);
    const back = connect(MEMBER_TOKEN);
    expect(await received(back, 'connected')).toBe(true);

    back.ws.terminate();
    expect(await until(() => room.getRoomPlayers(ROOM_CODE).length === 5)).toBe(true);
    room.closeCancelledLobby(ROOM_CODE);
    expect(room.recentlyLeftLobby(MEMBER_ID, ROOM_CODE)).toBe(false);
    expect(room.recentlyLeftLobby(MEMBER_ID, otherCode)).toBe(true);
  });

  describe('a friend whose connection drops just before Start', () => {
    const recoveryKey = 'gita-'.repeat(8);
    const gita = guests.createGuestSession('Gita', 'avatar-3', recoveryKey);
    const seat = { userId: gita.session.sessionId, displayName: 'Gita', avatarId: 'avatar-3', isGuest: true, isHost: false, teamId: 2 };

    async function _dropGita(token) {
      // A host without a saved avatar gets a random free one, and it must not be Gita's.
      const random = jest.spyOn(Math, 'random').mockReturnValue(0);
      const host = connect(token);
      expect(await received(host, 'connected')).toBe(true);
      random.mockRestore();
      const friend = connect(gita.token);
      expect(await received(friend, 'connected')).toBe(true);
      friend.ws.terminate();
      expect(await until(() => players(host).length === 1)).toBe(true);
      expect(reconnecting(host)).toEqual([seat]);
      return host;
    }

    function _expectSeats({ seats }, playerId) {
      expect(seats).toHaveLength(6);
      expect(seats.filter(({ isBot }) => !isBot)).toEqual([
        expect.objectContaining({ playerId, seatIndex: 0, isHost: true }),
        {
          playerId: seat.userId, displayName: 'Gita', avatarId: 'avatar-3', teamId: 2, seatIndex: 1,
          isBot: false, isGuest: true, isHost: false, guestRecoveryKey: recoveryKey,
        },
      ]);
    }

    it('keeps their seat in the game', async () => {
      const host = await _dropGita(hostToken);
      const startGame = jest.fn();
      room._setGameServer({ startGame });
      host.ws.send(JSON.stringify({ type: 'start_game' }));
      expect(await received(host, 'lobby-starting')).toBe(true);
      _expectSeats(startGame.mock.calls[0][0], hostId);
      expect(JSON.stringify(host.messages)).not.toContain(recoveryKey);
    });

    it('keeps their seat when the game is started over HTTP', async () => {
      serveRow({ ...ROOM_ROW, host_user_id: MEMBER_ID, host_guest_id: null });
      await _dropGita(MEMBER_TOKEN);
      const startGame = jest.spyOn(gameServer, 'startGame').mockResolvedValue(null);
      const res = await request(httpServer).post(`/api/rooms/${ROOM_CODE}/start`).set('Authorization', `Bearer ${MEMBER_TOKEN}`);
      expect(res.status).toBe(200);
      _expectSeats(startGame.mock.calls[0][0], MEMBER_ID);
      startGame.mockRestore();
    });
  });

  it('frees the seat of a player who says goodbye at once and still offers them the way back', async () => {
    const [host, member] = await _fillLobby(6);
    // The proxy in front of the live server passes on a closed connection only seconds later.
    member.ws.send(JSON.stringify({ type: 'leave' }));
    expect(await until(() => players(host).length === 5)).toBe(true);
    expect(reconnecting(host)).toEqual([]);
    expect((await join(friendToken)).status).toBe(200);
    expect(room.recentlyLeftLobby(MEMBER_ID, ROOM_CODE)).toBe(true);

    const back = connect(MEMBER_TOKEN);
    expect(await received(back, 'connected')).toBe(true);
    member.ws.close(1000);
    await once(member.ws, 'close');
    expect(await until(() => players(host).length === 6)).toBe(true);
    expect(room.getRoomPlayers(ROOM_CODE)).toHaveLength(6);
  });

  it('keeps the seat of a host who says goodbye for as long as the crown waits for them', async () => {
    const [host, member] = await _fillLobby(6);
    host.ws.send(JSON.stringify({ type: 'leave' }));
    expect(await until(() => players(member).length === 5)).toBe(true);
    expect(reconnecting(member)).toEqual([expect.objectContaining({ userId: hostId, isHost: false })]);
    expect((await join(friendToken)).status).toBe(409);
  });

  it('lets the host swap two players while a third one reconnects', async () => {
    const clients = await _fillLobby(6);
    const [host, , , , , last] = clients;
    const [, , teammate] = room.getRoomPlayers(ROOM_CODE);
    last.ws.terminate();
    expect(await until(() => players(host).length === 5)).toBe(true);
    const [held] = reconnecting(host);
    const swap = swapWithId => host.ws.send(JSON.stringify({ type: 'reassign_team', targetId: teammate.userId, teamId: 2, swapWithId }));
    const teamOf = id => players(host).find(({ userId }) => userId === id).teamId;

    swap(held.userId);
    expect(await received(host, 'error')).toBe(true);
    expect(teamOf(teammate.userId)).toBe(1);
    swap(MEMBER_ID);
    expect(await until(() => teamOf(teammate.userId) === 2)).toBe(true);
    expect(teamOf(MEMBER_ID)).toBe(1);
  });

  it('keeps a lobby with players in it out of the clean-up of old rooms', async () => {
    await room.refreshOpenLobbies();
    expect(chain.update).not.toHaveBeenCalled();
    expect(await received(connect(hostToken), 'connected')).toBe(true);
    await room.refreshOpenLobbies();
    expect(chain.update).toHaveBeenCalledWith({ updated_at: expect.any(String) });
    expect(chain.in).toHaveBeenLastCalledWith('code', [ROOM_CODE]);
    expect(chain.eq).toHaveBeenLastCalledWith('status', 'waiting');
  });

  it('holds pending rematch originals before any lobby socket connects', async () => {
    const original = await _fillLobby(6);
    const seats = room.buildSeatsFromClients(room.roomClients.get(ROOM_CODE), 6);
    for (const client of original) client.ws.terminate();
    expect(await until(() => !room.roomClients.has(ROOM_CODE))).toBe(true);
    room._resetRoomState();
    rematches.setPendingRematch(ROOM_CODE, { players: seats, playerCount: 6 });
    expect((await join(friendToken)).status).toBe(409);
    expect((await once(connect(friendToken).ws, 'close'))[0]).toBe(4009);
    expect((await join(MEMBER_TOKEN)).status).toBe(200);
    const member = connect(MEMBER_TOKEN);
    expect(await received(member, 'connected')).toBe(true);
    expect(players(member)[0].teamId).toBe(seats.find(seat => seat.playerId === MEMBER_ID).teamId);
  });

  it('uses the host’s updated bot level when the last player returns and starts the rematch', async () => {
    const startGame = jest.fn();
    room._setGameServer({ startGame });
    rematches.setPendingRematch(ROOM_CODE, {
      variant: 'remove_7s', playerCount: 6,
      players: [
        { playerId: hostId, seatIndex: 0, teamId: 1, isGuest: true },
        { playerId: MEMBER_ID, seatIndex: 1, teamId: 2 },
        { playerId: 'member-two', seatIndex: 2, teamId: 1 },
      ],
    });
    room.startRematchBotFillTimer(ROOM_CODE);
    const host = connect(hostToken);
    const member = connect(MEMBER_TOKEN);
    expect(await received(host, 'connected')).toBe(true);
    expect(host.messages.find(m => m.type === 'connected').botDifficulty).toBe('medium');
    expect(await received(member, 'connected')).toBe(true);

    host.ws.send(JSON.stringify({ type: 'set_rematch_bot_difficulty', botDifficulty: 'hard' }));
    expect(await received(member, 'rematch_bot_difficulty_changed')).toBe(true);
    member.ws.send(JSON.stringify({ type: 'set_rematch_bot_difficulty', botDifficulty: 'easy' }));
    expect(await received(member, 'error')).toBe(true);
    host.ws.send(JSON.stringify({ type: 'set_rematch_bot_difficulty', botDifficulty: 'unknown' }));
    expect(await received(host, 'error')).toBe(true);

    const last = connect(MEMBER_TWO_TOKEN);
    expect(await received(last, 'lobby-starting')).toBe(true);
    expect(last.messages.find(m => m.type === 'connected').botDifficulty).toBe('hard');
    expect(startGame).toHaveBeenCalledWith(expect.objectContaining({ botDifficulty: 'hard' }), supabase);
  });

  it.each([6, 8])('admits exactly one last arrival and preserves replacements at a %i-seat table', async count => {
    const row = { ...ROOM_ROW, player_count: count };
    serveRow(row);
    const admitted = [connect(hostToken), connect(MEMBER_TOKEN)];
    for (let i = 2; i < count - 1; i++) admitted.push(connect(guests.createGuestSession('Seat ' + i).token));
    await Promise.all(admitted.map(client => received(client, 'connected')));
    const before = lookups;
    const gate = deferred();
    nextLookup = () => gate.promise;
    const last = [connect(friendToken), connect(guests.createGuestSession('Challenger').token)];
    expect(await until(() => last.every(client => has(client, 'heartbeat')))).toBe(true);
    expect(lookups - before).toBe(1);
    gate.resolve({ data: row });
    expect(await until(() => last.every(client => has(client, 'connected') || has(client, 'closing')))).toBe(true);
    const denied = last.find(client => has(client, 'closing'));
    expect(denied.messages).toContainEqual({ type: 'closing', code: 4009, reason: 'Room is full' });
    expect(has(denied, 'room_players')).toBe(false);
    expect(last.filter(client => has(client, 'connected'))).toHaveLength(1);
    const seats = room.getRoomPlayers(ROOM_CODE, MEMBER_ID);
    expect(seats).toHaveLength(count);
    expect(seats.filter(player => player.teamId === 1)).toHaveLength(count / 2);
    for (const token of [hostToken, MEMBER_TOKEN]) {
      const returning = connect(token);
      expect(await received(returning, 'room_players')).toBe(true);
      expect(players(returning)).toEqual(seats);
    }
  });

  it.each([
    ['failed read', () => ({ data: null, error: { message: 'database unavailable' } }), 4500],
    ['thrown read', () => Promise.reject(new Error('offline')), 4500],
    ['absent room', () => ({ data: null, error: null }), 4004],
    ['started room', () => ({ data: { ...ROOM_ROW, status: 'in_progress' } }), 4007],
    ['completed room', () => ({ data: { ...ROOM_ROW, status: 'completed' } }), 4011],
    ['abandoned room', () => ({ data: { ...ROOM_ROW, status: 'abandoned' } }), 4012],
  ])('handles a %s at admission', async (_label, lookup, expectedCode) => {
    nextLookup = lookup;
    const joining = connect(friendToken);
    const [code] = await once(joining.ws, 'close');
    expect(code).toBe(expectedCode);
    expect(has(joining, 'connected')).toBe(false);
    expect(room.getRoomPlayers(ROOM_CODE)).toHaveLength(0);
  });

  it('isolates shared read failures by room and retries against fresh metadata', async () => {
    const before = lookups;
    const gate = deferred();
    nextLookup = () => gate.promise;
    const first = connect(hostToken);
    const second = connect(friendToken);
    expect(await until(() => [first, second].every(client => has(client, 'heartbeat')))).toBe(true);
    expect(lookups - before).toBe(1);
    serveRow(ROOM_ROW);
    const other = connect(MEMBER_TOKEN, 'OTHER1');
    expect(await received(other, 'connected')).toBe(true);
    expect(lookups - before).toBe(2);

    gate.resolve({ error: { message: 'room lookup failed' } });
    for (const client of [first, second]) {
      expect(await received(client, 'closing')).toBe(true);
      expect(client.messages.find(m => m.type === 'closing').code).toBe(4500);
      expect(has(client, 'connected')).toBe(false);
    }
    serveRow({ ...ROOM_ROW, status: 'in_progress' });
    expect((await once(connect(friendToken).ws, 'close'))[0]).toBe(4007);
    expect(lookups - before).toBe(3);
    expect(room.getRoomPlayers('OTHER1')).toHaveLength(1);
  });

  it('cancels an abandoned lookup only after the last waiting socket leaves', async () => {
    const before = lookups;
    const gate = deferred();
    nextLookup = () => gate.promise;
    const first = connect(hostToken);
    const second = connect(friendToken);
    expect(await until(() => [first, second].every(client => has(client, 'heartbeat')))).toBe(true);
    expect(lookups - before).toBe(1);
    const [signal] = chain.abortSignal.mock.lastCall;
    first.ws.close();
    expect(await until(() => wss.clients.size === 1)).toBe(true);
    expect(signal.aborted).toBe(false);
    second.ws.close();
    expect(await until(() => signal.aborted)).toBe(true);

    serveRow(ROOM_ROW);
    const retry = connect(hostToken);
    expect(await received(retry, 'room_players')).toBe(true);
    gate.resolve({ data: ROOM_ROW });
    expect(lookups - before).toBe(2);
    expect(hostFlags(retry)).toEqual({ Host: true });
  });

  it('expires a shared lookup with continuing waiters and ignores its late reply after a retry', async () => {
    jest.useFakeTimers({ advanceTimers: true, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const liveHost = connect(hostToken);
    expect(await received(liveHost, 'room_players')).toBe(true);
    const originalSeat = players(liveHost)[0];
    const before = lookups;
    const stalled = deferred();
    nextLookup = () => stalled.promise;
    const first = connect(hostToken);
    expect(await received(first, 'heartbeat')).toBe(true);
    const [signal] = chain.abortSignal.mock.lastCall;

    await jest.advanceTimersByTimeAsync(8_000);
    const late = connect(friendToken);
    expect(await received(late, 'heartbeat')).toBe(true);
    expect(signal.aborted).toBe(false);
    expect(lookups - before).toBe(1);
    await jest.advanceTimersByTimeAsync(2_000);
    for (const waiter of [first, late]) {
      expect(await received(waiter, 'closing')).toBe(true);
      expect(waiter.messages.find(m => m.type === 'closing').code).toBe(4500);
      expect(has(waiter, 'connected')).toBe(false);
    }
    expect(signal.aborted).toBe(true);
    expect(has(liveHost, 'closing')).toBe(false);

    serveRow(ROOM_ROW);
    const restored = connect(hostToken);
    expect(await received(restored, 'room_players')).toBe(true);
    expect(players(restored)).toEqual([originalSeat]);
    const fresh = deferred();
    nextLookup = () => fresh.promise;
    const friend = connect(friendToken);
    expect(await received(friend, 'heartbeat')).toBe(true);
    stalled.resolve({ data: { ...ROOM_ROW, status: 'in_progress' } });
    await new Promise(resolve => setImmediate(resolve));
    const member = connect(MEMBER_TOKEN);
    expect(await received(member, 'heartbeat')).toBe(true);
    expect(lookups - before).toBe(3);
    fresh.resolve({ data: ROOM_ROW });

    expect(await until(() => players(restored).length === 3)).toBe(true);
    expect(has(restored, 'closing')).toBe(false);
    expect(players(restored).filter(player => player.isHost)).toEqual([originalSeat]);
    expect(lookups - before).toBe(3);
  });

  it('drops start recovery if its last socket leaves during the claim read', async () => {
    const before = lookups;
    const claim = deferred();
    const starting = {
      ...ROOM_ROW, status: 'starting', game_start_id: 'opening-deal',
      updated_at: new Date(Date.now() - 65_000).toISOString(),
    };
    nextLookup = () => lookups === before + 1 ? { data: starting } : claim.promise;
    const pending = connect(hostToken);
    expect(await until(() => lookups === before + 2)).toBe(true);
    const signals = chain.abortSignal.mock.calls.slice(-2).map(([signal]) => signal);
    expect(signals[0]).toBe(signals[1]);
    pending.ws.close();
    expect(await until(() => signals[1].aborted)).toBe(true);
    claim.resolve({ data: starting });
    await new Promise(resolve => setImmediate(resolve));
    expect(chain.update).not.toHaveBeenCalled();
    expect(lookups - before).toBe(2);
  });

  it('honors a host transfer committed during a shared read even if the new host leaves', async () => {
    const friend = connect(friendToken);
    expect(await received(friend, 'room_players')).toBe(true);
    const newHostId = players(friend)[0].userId;
    const gate = deferred();
    nextLookup = () => gate.promise;
    const former = connect(hostToken);
    const newcomer = connect(MEMBER_TOKEN);
    expect(await until(() => [former, newcomer].every(client => has(client, 'heartbeat')))).toBe(true);

    serveRow(ROOM_ROW);
    await room._executeHostTransfer(ROOM_CODE, hostId, true);
    expect(await received(friend, 'host_changed')).toBe(true);
    friend.ws.close();
    expect(await until(() => !room.roomClients.has(ROOM_CODE))).toBe(true);
    gate.resolve({ data: ROOM_ROW });

    expect(await until(() => players(former).length === 2)).toBe(true);
    expect(players(former)).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: hostId, isHost: false }),
      expect.objectContaining({ userId: MEMBER_ID, isHost: false }),
    ]));
    expect(room.hostTransferTimers.get(ROOM_CODE).previousHostId).toBe(newHostId);
  });

  it('keeps the newer seat when authentication for an older tab finishes late', async () => {
    const gate = deferred();
    supabase.auth.getUser.mockImplementationOnce(() => gate.promise);
    const older = connect(MEMBER_TOKEN);
    expect(await received(older, 'heartbeat')).toBe(true);
    const newer = connect(MEMBER_TOKEN);
    expect(await received(newer, 'room_players')).toBe(true);
    gate.resolve({ data: { user: { id: MEMBER_ID, user_metadata: { display_name: 'Member' } } } });
    expect((await once(older.ws, 'close'))[0]).toBe(4006);
    expect(has(older, 'connected')).toBe(false);
    expect(has(newer, 'closing')).toBe(false);
    expect(players(newer)).toHaveLength(1);
    expect(players(newer)[0].userId).toBe(MEMBER_ID);
  });

  it('retries an unavailable account verifier without replacing the existing seat', async () => {
    const seated = connect(MEMBER_TOKEN);
    expect(await received(seated, 'room_players')).toBe(true);
    supabase.auth.getUser.mockResolvedValueOnce({ error: { status: 503 } });
    const refused = connect(MEMBER_TOKEN);
    expect((await once(refused.ws, 'close'))[0]).toBe(4500);
    expect(has(seated, 'closing')).toBe(false);
    const returning = connect(MEMBER_TOKEN);
    expect(await received(returning, 'room_players')).toBe(true);
    expect(players(returning)).toEqual(players(seated));
  });

  it('discards an aborted lobby lookup before a fresh read registers players', async () => {
    const completed = { ...ROOM_ROW, status: 'completed', host_user_id: MEMBER_ID, host_guest_id: null };
    const waiting = { ...completed, status: 'waiting' };
    const slow = deferred();
    nextLookup = () => slow.promise;
    const before = lookups;
    const early = connect(friendToken);
    expect(await until(() => lookups === before + 1)).toBe(true);
    const [oldSignal] = chain.abortSignal.mock.lastCall;
    room.closePendingRoomLookup(ROOM_CODE, 4500, 'Lobby lookup expired');
    expect(oldSignal.aborted).toBe(true);
    expect(await received(early, 'closing')).toBe(true);
    expect(early.messages.find(m => m.type === 'closing').code).toBe(4500);

    const fresh = deferred();
    nextLookup = () => fresh.promise;
    const host = connect(MEMBER_TOKEN);
    expect(await until(() => lookups === before + 2)).toBe(true);
    slow.resolve({ data: completed });
    await new Promise(resolve => setImmediate(resolve));
    const retry = connect(friendToken);
    expect(await received(retry, 'heartbeat')).toBe(true);
    expect(lookups - before).toBe(2);
    fresh.resolve({ data: waiting });
    expect(await until(() => players(host).length === 2 && players(retry).length === 2)).toBe(true);
    expect(players(host).find(p => p.isHost).userId).toBe(MEMBER_ID);
    expect(players(host)).toEqual(players(retry));
  });

  it('retries a join when Start froze the roster during its room lookup', async () => {
    const gate = deferred();
    nextLookup = () => gate.promise;
    const before = lookups;
    const joining = connect(friendToken);
    expect(await until(() => lookups === before + 1)).toBe(true);
    room._startingRooms.add(ROOM_CODE);
    try {
      gate.resolve({ data: ROOM_ROW });
      expect((await once(joining.ws, 'close'))[0]).toBe(4500);
      expect(room.getRoomPlayers(ROOM_CODE)).toHaveLength(0);
    } finally {
      room._startingRooms.delete(ROOM_CODE);
    }
  });

  it('waits for a persisted opening claim and admits the same guest after it expires', async () => {
    let row = { ...ROOM_ROW, status: 'starting', game_start_id: 'opening-deal', updated_at: new Date().toISOString() };
    nextLookup = () => Promise.resolve({ data: row, error: null });

    const joining = connect(friendToken);
    expect(await received(joining, 'closing')).toBe(true);
    expect(joining.messages).toContainEqual({ type: 'closing', code: 4500, reason: 'Game start is pending' });
    expect(room.getRoomPlayers(ROOM_CODE)).toHaveLength(0);

    row.updated_at = new Date(Date.now() - 65_000).toISOString();
    chain.update.mockImplementationOnce(changes => {
      row = { ...row, ...changes };
      return chain;
    });
    const returning = connect(friendToken);
    expect(await received(returning, 'room_players')).toBe(true);
    expect(row).toMatchObject({ status: 'waiting', game_start_id: null });
    expect(roster(returning)).toEqual(['Friend']);
  });


  it('keeps serving the lobby after a message handler throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const checkSpy = jest.spyOn(rateLimiter, 'check').mockImplementationOnce(() => { throw new Error('handler failed'); });
    const host = connect(hostToken);
    await received(host, 'room_players');

    host.ws.send(JSON.stringify({ type: 'change_team', teamId: 2 }));
    host.ws.send(JSON.stringify({ type: 'change_team', teamId: 2 }));

    expect(await until(() => players(host)[0]?.teamId === 2)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[RoomWS]'), expect.any(Error));
    checkSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('assigns the saved avatar and name on entry', async () => {
    memberProfile = { display_name: 'Renamed', avatar_id: 'avatar-6' };
    const member = connect(MEMBER_TOKEN);
    await received(member, 'room_players');
    expect(players(member)).toEqual([expect.objectContaining({ displayName: 'Renamed', avatarId: 'avatar-6' })]);
  });

  it('admits a player to a lobby without a voice column', async () => {
    const { voice_enabled, ...legacyRow } = ROOM_ROW;
    const before = chain.select.mock.calls.length;
    nextLookup = () => {
      const fields = chain.select.mock.calls.at(-1)[0];
      return fields.includes('voice_enabled')
        ? { error: { code: '42703', message: 'column rooms.voice_enabled does not exist' } }
        : { data: legacyRow };
    };
    const client = connect(hostToken);
    expect(await received(client, 'connected')).toBe(true);
    expect(client.messages.find(m => m.type === 'connected')).not.toHaveProperty('voiceEnabled');
    const queries = chain.select.mock.calls.slice(before).map(([fields]) => fields);
    expect(queries).toHaveLength(2);
    expect(queries[1]).not.toContain('voice_enabled');
  });

  it('lets a guest host enable voice once two signed-in players are seated and sends the choice to late arrivals', async () => {
    const host = connect(hostToken);
    await received(host, 'connected');
    expect(host.messages.find(m => m.type === 'connected').voiceEnabled).toBe(false);
    const toggle = JSON.stringify({ type: 'set_voice_enabled', enabled: true });

    const member = connect(MEMBER_TOKEN);
    await received(member, 'connected');
    host.ws.send(toggle);
    expect(await received(host, 'error')).toBe(true);
    expect(host.messages.find(m => m.type === 'error').message).toMatch(/two signed-in players/);
    expect(chain.update).not.toHaveBeenCalled();

    const secondMember = connect(MEMBER_TWO_TOKEN);
    await received(secondMember, 'connected');
    member.ws.send(toggle);
    expect(await received(member, 'error')).toBe(true);
    expect(chain.update).not.toHaveBeenCalled();

    serveRow({ ...ROOM_ROW, voice_enabled: true });
    host.ws.send(toggle);
    for (const client of [host, member, secondMember]) {
      expect(await received(client, 'voice_enabled_changed')).toBe(true);
      expect(client.messages).toContainEqual({ type: 'voice_enabled_changed', enabled: true });
    }
    expect(chain.update).toHaveBeenCalledWith({ voice_enabled: true });
    expect(chain.eq).toHaveBeenCalledWith('host_guest_id', hostId);
    expect(chain.eq).toHaveBeenCalledWith('status', 'waiting');
    expect(chain.eq).toHaveBeenCalledWith('is_matchmaking', false);

    const late = connect(friendToken);
    await received(late, 'connected');
    expect(late.messages.find(m => m.type === 'connected').voiceEnabled).toBe(true);
    serveRow({ ...ROOM_ROW, voice_enabled: false });
    host.ws.send(JSON.stringify({ type: 'set_voice_enabled', enabled: false }));
    expect(await received(late, 'voice_enabled_changed')).toBe(true);
    expect(late.messages).toContainEqual({ type: 'voice_enabled_changed', enabled: false });
  });

  it('lets two owners join with the same legendary avatar and select it again', async () => {
    memberProfile = { display_name: 'First', avatar_id: 'avatar-13' };
    rewardRpc.mockResolvedValue({ data: { owned: ['avatar-13'] } });
    const first = connect(MEMBER_TWO_TOKEN);
    await received(first, 'room_players');
    memberProfile = { display_name: 'Second', avatar_id: 'avatar-13' };
    const second = connect(MEMBER_TOKEN);
    await received(second, 'room_players');
    expect(players(second).map(player => player.avatarId)).toEqual(['avatar-13', 'avatar-13']);

    for (const avatarId of ['avatar-2', 'avatar-13']) {
      second.ws.send(JSON.stringify({ type: 'set_avatar', avatarId }));
      expect(await until(() => players(first).find(player => player.userId === MEMBER_ID)?.avatarId === avatarId)).toBe(true);
    }
    expect(players(first).map(player => player.avatarId)).toEqual(['avatar-13', 'avatar-13']);
  });

  it('keeps the first pick and assigns an available avatar for this lobby only', async () => {
    memberProfile = { display_name: 'Renamed', avatar_id: 'avatar-1' };
    const host = connect(hostToken);
    await received(host, 'room_players');
    const member = connect(MEMBER_TOKEN);
    await received(member, 'room_players');
    const assigned = players(member).find(p => p.userId === MEMBER_ID).avatarId;
    expect(assigned).toMatch(/^avatar-(?:[2-9]|1[0-2])$/);
    member.ws.send(JSON.stringify({ type: 'set_avatar', avatarId: 'avatar-1' }));
    await received(member, 'error');
    expect(players(member).find(p => p.userId === hostId).avatarId).toBe('avatar-1');
    const secondTab = connect(MEMBER_TOKEN);
    await received(secondTab, 'room_players');
    expect(players(secondTab).find(p => p.userId === MEMBER_ID).avatarId).toBe(assigned);
    secondTab.ws.close();
    host.ws.close();
    await until(() => wss.clients.size === 0);
    const fresh = connect(MEMBER_TOKEN, 'OTHER1');
    await received(fresh, 'room_players');
    expect(players(fresh)[0].avatarId).toBe('avatar-1');
  });

  it('keeps the lobby registered when a replaced socket closes late', async () => {
    const first = connect(hostToken);
    await received(first, 'connected');
    first.ws._socket.pause(); // a client that has gone quiet never answers the server's close

    const second = connect(hostToken); // the host comes back; the server replaces the first socket
    await received(second, 'connected');
    second.ws.close();                 // and leaves again, which empties the lobby
    await until(() => !room.roomClients.has(ROOM_CODE));

    const third = connect(hostToken);
    await received(third, 'connected');

    first.ws._socket.resume();         // the first socket's close reaches the server only now
    await until(() => wss.clients.size === 1);

    const friend = connect(friendToken);
    await received(friend, 'room_players');

    expect(roster(friend)).toEqual(['Host', 'Friend']);
    await until(() => roster(third).length === 2, 300);
    expect(roster(third)).toEqual(['Host', 'Friend']);
  });

  it('closes a pending player join when the waiting-room read returns after abandonment', async () => {
    const gate = deferred();
    nextLookup = () => gate.promise;
    const before = lookups;
    const pending = connect(friendToken);
    expect(await until(() => lookups === before + 1)).toBe(true);
    room.closeCancelledLobby(ROOM_CODE);
    serveRow({ ...ROOM_ROW, status: 'cancelled' });
    expect((await once(connect(hostToken).ws, 'close'))[0]).toBe(4005);
    expect(lookups - before).toBe(2);
    gate.resolve({ data: ROOM_ROW, error: null });
    await until(() => has(pending, 'connected') || has(pending, 'closing'));
    expect(pending.messages).toContainEqual({ type: 'closing', code: 4005, reason: 'Lobby closed' });
    expect(has(pending, 'connected')).toBe(false);
    expect(room.roomMeta.has(ROOM_CODE)).toBe(false);
    expect(room.roomClients.has(ROOM_CODE)).toBe(false);
  });

  it('does not register a socket that closed during the room lookup', async () => {
    const gate = deferred();
    nextLookup = () => gate.promise;
    const before = lookups;

    const early = connect(friendToken);
    await until(() => lookups === before + 1); // handler is parked on the room row
    early.ws.close();
    await until(() => wss.clients.size === 0);

    gate.resolve({ data: ROOM_ROW, error: null });
    await sleep(30);

    expect(room.getRoomPlayers(ROOM_CODE)).toEqual([]);
  });

  it('does not let a socket that closed during the room lookup evict the live one', async () => {
    const live = connect(hostToken);
    await received(live, 'connected');

    const gate = deferred();
    nextLookup = () => gate.promise;
    const before = lookups;
    const stale = connect(hostToken);
    await until(() => lookups === before + 1);
    stale.ws.close();
    await until(() => wss.clients.size === 1);

    nextLookup = null;
    gate.resolve({ data: ROOM_ROW, error: null });
    await sleep(30);

    const friend = connect(friendToken);
    await received(friend, 'room_players');

    expect(has(live, 'closing')).toBe(false);
    await until(() => roster(live).length === 2, 300);
    expect(roster(live)).toEqual(['Host', 'Friend']);
  });

  it('logs each join and leave with the room size', async () => {
    const host = connect(hostToken);
    await received(host, 'connected');
    host.ws.close();
    await until(() => wss.clients.size === 0);

    const lines = logSpy.mock.calls.map((args) => args.join(' '));
    expect(lines).toContain(`[RoomWS] join room=${ROOM_CODE} user=${hostId} players=1`);
    expect(lines).toContain(`[RoomWS] leave room=${ROOM_CODE} user=${hostId} players=0`);
  });

  it('flags the guest named in host_guest_id as host', async () => {
    const host = connect(hostToken);
    await received(host, 'room_players');

    expect(hostFlags(host)).toEqual({ Host: true });
    expect(chain.select.mock.calls.some(([cols]) => cols.includes('host_guest_id'))).toBe(true);
  });

  it('flags the registered user named in host_user_id as host', async () => {
    serveRow({ ...ROOM_ROW, host_user_id: MEMBER_ID, host_guest_id: null });
    const member = connect(MEMBER_TOKEN);
    await received(member, 'room_players');

    expect(hostFlags(member)).toEqual({ Player: true });
  });

  it('does not flag a second player the room row names while the host is connected', async () => {
    const host = connect(hostToken);
    await received(host, 'connected');

    serveRow({ ...ROOM_ROW, host_user_id: MEMBER_ID });
    const member = connect(MEMBER_TOKEN);
    await received(member, 'room_players');

    expect(hostFlags(member)).toEqual({ Host: true, Player: false });
  });

  it('keeps the crown a transfer gave when that player reconnects', async () => {
    const first = connect(friendToken);
    await received(first, 'connected');
    const friendId = first.messages.find((m) => m.type === 'connected').userId;
    room.roomClients.get(ROOM_CODE).get(friendId).isHost = true;

    const second = connect(friendToken);
    await received(second, 'room_players');
    await received(first, 'closing');
    await until(() => wss.clients.size === 1);
    await sleep(30);

    expect(hostFlags(second)).toEqual({ Friend: true });
    expect(has(second, 'host_disconnected')).toBe(false);
  });

  it('keeps the host flagged when the host opens a second socket', async () => {
    const first = connect(hostToken);
    await received(first, 'connected');

    const second = connect(hostToken);
    await received(second, 'room_players');
    await received(first, 'closing');
    await until(() => wss.clients.size === 1);
    await sleep(30);

    expect(first.messages.find((m) => m.type === 'closing').code).toBe(4006);
    expect(hostFlags(second)).toEqual({ Host: true });
    expect(players(second)).toHaveLength(1);
    expect(players(second)[0]).toMatchObject({ userId: hostId, isHost: true });
    expect(has(second, 'host_disconnected')).toBe(false);
  });

  describe('the host hands the lobby to another player', () => {
    const FAILED = { type: 'error', message: 'Could not change the host. Check that the lobby is still open.' };
    const idOf = (client) => client.messages.find((m) => m.type === 'connected').userId;
    const makeHost = (client, targetId) => client.ws.send(JSON.stringify({ type: 'make_host', targetId }));
    let host;
    let friend;

    beforeEach(async () => {
      host = connect(hostToken);
      await received(host, 'connected');
      friend = connect(friendToken);
      await until(() => players(host).length === 2);
    });

    it('moves the controls and the room, and the new host can give them back', async () => {
      const row = { ...ROOM_ROW };
      _mockHostUpdate(row);
      makeHost(host, idOf(friend));
      expect(await received(host, 'host_changed')).toBe(true);
      expect(await received(friend, 'host_changed')).toBe(true);
      expect(friend.messages.find((m) => m.type === 'host_changed')).toEqual({
        type: 'host_changed', newHostId: idOf(friend), newHostName: 'Friend',
      });
      await until(() => hostFlags(host).Friend);
      expect(hostFlags(host)).toEqual({ Host: false, Friend: true });
      expect(row).toMatchObject({ host_user_id: null, host_guest_id: idOf(friend) });

      _mockHostUpdate(row);
      makeHost(friend, hostId);
      await until(() => hostFlags(friend).Host);
      expect(hostFlags(friend)).toEqual({ Host: true, Friend: false });
      expect(row.host_guest_id).toBe(hostId);
    });

    it.each([
      ['somebody who is not the host', () => friend, () => idOf(friend)],
      ['the host, for themselves', () => host, () => hostId],
      ['the host, for a player who is not there', () => host, () => 'nobody'],
      ['the host, without naming a player', () => host, () => undefined],
    ])('refuses a request from %s', async (_who, sender, target) => {
      makeHost(sender(), target());
      expect(await received(sender(), 'error')).toBe(true);
      expect(sender().messages.at(-1)).toEqual(FAILED);
      expect(hostFlags(host)).toEqual({ Host: true, Friend: false });
      expect(chain.update).not.toHaveBeenCalled();
    });

    it('keeps the host and says so when the room cannot be saved', async () => {
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      nextLookup = async () => ({ data: null, error: new Error('offline') });
      makeHost(host, idOf(friend));
      expect(await received(host, 'error')).toBe(true);
      expect(host.messages.at(-1)).toEqual(FAILED);
      expect(has(friend, 'host_changed')).toBe(false);
      expect(hostFlags(friend)).toEqual({ Host: true, Friend: false });
      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
      errors.mockRestore();
    });
  });

  describe('host transfer timer while no host is connected', () => {
    // ws and Node streams need real nextTick and setImmediate.
    const fakeClock = () => jest.useFakeTimers({
      advanceTimers: true,
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const indexOf = (client, type) => client.messages.findIndex((m) => m.type === type);
    const count = (client, type) => client.messages.filter((m) => m.type === type).length;
    const userIdOf = (client) => client.messages.find((m) => m.type === 'connected').userId;

    it('starts the timer when a non-host joins an empty private lobby', async () => {
      const friend = connect(friendToken);
      await received(friend, 'host_disconnected');

      expect(indexOf(friend, 'connected')).toBeLessThan(indexOf(friend, 'room_players'));
      expect(indexOf(friend, 'room_players')).toBeLessThan(indexOf(friend, 'host_disconnected'));
      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(true);
    });

    it('cancels the timer when the stored host joins', async () => {
      const friend = connect(friendToken);
      await received(friend, 'host_disconnected');
      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(true);

      const host = connect(hostToken);
      await received(friend, 'host_reconnected');
      await received(host, 'room_players');

      expect(has(friend, 'host_reconnected')).toBe(true);
      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
      expect(hostFlags(host)).toEqual({ Friend: false, Host: true });
    });

    it('promotes the first player when the stored host does not join within 60 seconds', async () => {
      fakeClock();
      const friend = connect(friendToken);
      await received(friend, 'host_disconnected');
      const friendId = userIdOf(friend);

      await jest.advanceTimersByTimeAsync(60_000);
      await received(friend, 'host_changed');
      await until(() => hostFlags(friend).Friend === true, 300);

      expect(friend.messages.find((m) => m.type === 'host_changed').newHostId).toBe(friendId);
      expect(hostFlags(friend)).toEqual({ Friend: true });
      expect(chain.update).toHaveBeenCalledWith({ host_user_id: null, host_guest_id: friendId });
      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
    });

    it('tells the former host who runs the lobby now', async () => {
      fakeClock();
      const host = connect(hostToken);
      await received(host, 'connected');
      host.ws.terminate();
      await until(() => !room.roomClients.has(ROOM_CODE));
      const friend = connect(friendToken);
      await received(friend, 'host_disconnected');
      await jest.advanceTimersByTimeAsync(60_000);
      await received(friend, 'host_changed');

      serveRow({ ...ROOM_ROW, host_guest_id: userIdOf(friend) });
      const back = connect(hostToken);
      await received(back, 'host_changed');
      expect(back.messages.find((m) => m.type === 'host_changed')).toEqual({
        type: 'host_changed', newHostId: userIdOf(friend), newHostName: 'Friend',
      });
      expect(hostFlags(back)).toEqual({ Friend: true, Host: false });
      expect(count(friend, 'host_changed')).toBe(1);

      back.ws.terminate();
      await until(() => players(friend).length === 1);
      const again = connect(hostToken);
      await received(again, 'room_players');
      await sleep(50);
      expect(has(again, 'host_changed')).toBe(false);
    });

    it('starts the timer for a room row with no host in either column', async () => {
      serveRow({ ...ROOM_ROW, host_user_id: null, host_guest_id: null });
      const friend = connect(friendToken);
      await received(friend, 'host_disconnected');

      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(true);
      expect(hostFlags(friend)).toEqual({ Friend: false });
    });

    it('cancels a timer armed for a former host when a different flagged host joins', async () => {
      serveRow({ ...ROOM_ROW, host_guest_id: 'former-host-id' });
      const friend = connect(friendToken);
      await received(friend, 'host_disconnected');
      expect(room.hostTransferTimers.get(ROOM_CODE).previousHostId).toBe('former-host-id');

      serveRow(ROOM_ROW);
      const host = connect(hostToken);
      await received(friend, 'host_reconnected');
      await received(host, 'room_players');

      expect(has(friend, 'host_reconnected')).toBe(true);
      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
      expect(hostFlags(host)).toEqual({ Friend: false, Host: true });
    });

    it('does not restart the timer when a second non-host joins', async () => {
      fakeClock();
      const friend = connect(friendToken);
      await received(friend, 'host_disconnected');
      const { expiresAt } = friend.messages.find((m) => m.type === 'host_disconnected');

      await jest.advanceTimersByTimeAsync(1_000);
      const member = connect(MEMBER_TOKEN);
      await received(member, 'room_players');
      await jest.advanceTimersByTimeAsync(5_000);
      await received(member, 'host_disconnect_tick');

      expect(count(friend, 'host_disconnected')).toBe(1);
      expect(has(member, 'host_disconnected')).toBe(false);
      expect(member.messages.find((m) => m.type === 'host_disconnect_tick').expiresAt).toBe(expiresAt);
    });
  });
});
