'use strict';

/**
 * Lobby socket lifecycle at the WebSocket layer (real ws clients against the
 * attached room socket server):
 *
 * 1. A close that arrives late from a replaced socket must not unregister the
 *    lobby the same player has since rejoined.
 * 2. A socket that closes while the handler awaits the room row is not
 *    registered, and does not evict the player's live socket.
 * 3. A spectator's earlier socket closing does not unsubscribe their newer one.
 * 4. Every join and leave is logged with the room size.
 * 5. The host flag comes from the room row, and a reconnecting player keeps
 *    the crown they hold in the lobby.
 * 6. In a private room the host transfer timer runs exactly while no
 *    connected player is flagged host.
 */

const http      = require('http');
const WebSocket = require('ws');

const ROOM_CODE = 'LOBBY1';
const MEMBER_TOKEN = 'registered-member-token';
const MEMBER_ID    = 'registered-member-id';
const MEMBER_TWO_TOKEN = 'second-registered-member-token';
const ROOM_ROW  = {
  id: 'room-id-lobby1', code: ROOM_CODE, host_user_id: null, status: 'waiting',
  player_count: 6, is_matchmaking: false, spectator_token: 'SPECTOK', voice_enabled: false,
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
  let httpServer, port, wss, room, logSpy;
  let hostToken, hostId, friendToken;
  let lookups = 0;
  let chain;
  const rewardRpc = jest.fn();
  let memberProfile = null;
  let nextLookup = null;
  const sockets = [];

  function connect(token, query = '') {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/room/${ROOM_CODE}?token=${token}${query}`);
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
  const hostFlags = (client) => Object.fromEntries(players(client).map((p) => [p.displayName, p.isHost]));
  const serveRow = (row) => { nextLookup = () => Promise.resolve({ data: row, error: null }); };
  const roster = (client) => {
    const snapshots = client.messages.filter((m) => m.type === 'room_players');
    return snapshots.length ? snapshots[snapshots.length - 1].players.map((p) => p.displayName) : null;
  };

  beforeAll((done) => {
    jest.resetModules();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    chain = {};
    chain.select      = jest.fn(() => chain);
    chain.eq          = jest.fn(() => chain);
    chain.update      = jest.fn(() => chain);
    chain.maybeSingle = jest.fn(() => {
      lookups += 1;
      return nextLookup ? nextLookup() : Promise.resolve({ data: ROOM_ROW, error: null });
    });
    const supabase = {
      rpc: rewardRpc,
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
    require('../db/supabase')._setSupabaseClient(supabase);

    const guests = require('../sessions/guestSessionStore');
    const host   = guests.createGuestSession('Host');
    hostToken    = host.token;
    hostId       = host.session.sessionId;
    friendToken  = guests.createGuestSession('Friend').token;
    ROOM_ROW.host_guest_id = hostId;

    room = require('../ws/roomSocketServer');
    room._setSupabaseClientFactory(() => supabase);

    httpServer = http.createServer();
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
    jest.useRealTimers();
    chain.update.mockClear();
    logSpy.mockClear();
  });

  afterAll((done) => {
    logSpy.mockRestore();
    wss.close();
    httpServer.close(done);
  });

  it('assigns the saved avatar and name on entry', async () => {
    memberProfile = { display_name: 'Renamed', avatar_id: 'avatar-6' };
    const member = connect(MEMBER_TOKEN);
    await received(member, 'room_players');
    expect(players(member)).toEqual([expect.objectContaining({ displayName: 'Renamed', avatarId: 'avatar-6' })]);
  });

  it.each(['', '&role=spectator&spectator_token=SPECTOK'])('admits a legacy lobby connection %s without offering voice', async query => {
    const { voice_enabled, ...legacyRow } = ROOM_ROW;
    const before = chain.select.mock.calls.length;
    nextLookup = () => {
      const fields = chain.select.mock.calls.at(-1)[0];
      return fields.includes('voice_enabled')
        ? { error: { code: '42703', message: 'column rooms.voice_enabled does not exist' } }
        : { data: legacyRow };
    };
    const client = connect(hostToken, query);
    expect(await received(client, 'connected')).toBe(true);
    expect(client.messages.find(m => m.type === 'connected')).not.toHaveProperty('voiceEnabled');
    const queries = chain.select.mock.calls.slice(before).map(([fields]) => fields);
    expect(queries).toHaveLength(2);
    expect(queries[1]).not.toContain('voice_enabled');
    if (query) expect(queries[1]).toContain('spectator_token');
  });

  it('lets a guest host enable voice once two signed-in players are seated and sends the choice to late arrivals', async () => {
    const host = connect(hostToken);
    await received(host, 'connected');
    expect(host.messages.find(m => m.type === 'connected').voiceEnabled).toBe(false);
    const toggle = JSON.stringify({ type: 'set_voice_enabled', enabled: true });

    const spectator = connect(MEMBER_TWO_TOKEN, '&role=spectator&spectator_token=SPECTOK');
    await received(spectator, 'connected');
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
    for (const client of [host, member, spectator]) {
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
    const fresh = connect(MEMBER_TOKEN);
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

  it.each([
    ['player', ''],
    ['spectator', '&role=spectator&spectator_token=SPECTOK'],
  ])('closes a pending %s join when the waiting-room read returns after abandonment', async (_, query) => {
    const gate = deferred();
    nextLookup = () => gate.promise;
    const before = lookups;
    const pending = connect(friendToken, query);
    expect(await until(() => lookups === before + 1)).toBe(true);
    room.closeCancelledLobby(ROOM_CODE);
    gate.resolve({ data: ROOM_ROW, error: null });
    await until(() => has(pending, 'connected') || has(pending, 'closing'));
    expect(pending.messages).toContainEqual({ type: 'closing', code: 4005, reason: 'Lobby closed' });
    expect(has(pending, 'connected')).toBe(false);
    expect(room.roomMeta.has(ROOM_CODE)).toBe(false);
    expect(room.roomClients.has(ROOM_CODE)).toBe(false);
    expect(room.roomSpectators.has(ROOM_CODE)).toBe(false);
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

  it('keeps a spectator subscribed when their earlier socket closes', async () => {
    const watch = '&role=spectator&spectator_token=SPECTOK';
    const first = connect(friendToken, watch);
    await received(first, 'connected');
    const second = connect(friendToken, watch);
    await received(second, 'connected');
    first.ws.close();
    await until(() => wss.clients.size === 1);

    const host = connect(hostToken);
    await received(host, 'connected');

    await until(() => roster(second).length === 1, 300);
    expect(roster(second)).toEqual(['Host']);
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

    expect(hostFlags(member)).toEqual({ Member: true });
  });

  it('does not flag a second player the room row names while the host is connected', async () => {
    const host = connect(hostToken);
    await received(host, 'connected');

    serveRow({ ...ROOM_ROW, host_user_id: MEMBER_ID });
    const member = connect(MEMBER_TOKEN);
    await received(member, 'room_players');

    expect(hostFlags(member)).toEqual({ Host: true, Member: false });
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

    it('starts no timer in a matchmaking room', async () => {
      serveRow({ ...ROOM_ROW, is_matchmaking: true });
      const friend = connect(friendToken);
      await received(friend, 'room_players');
      await sleep(30);

      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);
      expect(has(friend, 'host_disconnected')).toBe(false);
    });

    it('starts no timer on a spectator join, and starts one on the next player join', async () => {
      const watcher = connect(friendToken, '&role=spectator&spectator_token=SPECTOK');
      await received(watcher, 'room_players');
      await sleep(30);
      expect(room.hostTransferTimers.has(ROOM_CODE)).toBe(false);

      const member = connect(MEMBER_TOKEN);
      await received(member, 'host_disconnected');
      await sleep(30);

      expect(count(watcher, 'host_disconnected')).toBe(1);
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
