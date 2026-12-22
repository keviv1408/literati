jest.useFakeTimers();

const { _openRematchVote, handleRematchVote, handleRematchInitiate, startGame } = require('../game/gameSocketServer');
const { _clearAll, setGame, getGame, registerConnection, removeConnection } = require('../game/gameStore');
const { clearRematch, getVoteSummary, REMATCH_VOTE_TIMEOUT_MS } = require('../game/rematchStore');
const { _setSupabaseClient } = require('../db/supabase');

const code = 'ABCDEF';
const host = 'guest-host';
let gs;
let ws;
let db;

beforeEach(() => {
  db = { rpc: jest.fn().mockResolvedValue({ data: true }), from: jest.fn() };
  _setSupabaseClient(db);
  ws = { readyState: 1, send: jest.fn() };
  gs = {
    roomCode: code, roomId: 'room', status: 'completed', hostPlayerId: host,
    rematchWindow: { roundId: 'round', expiresAt: Date.now() + REMATCH_VOTE_TIMEOUT_MS },
    players: ['other', host, 'bot-1', 'bot-2', 'bot-3', 'bot-4'].map((playerId, seatIndex) => ({
      playerId, seatIndex, isBot: seatIndex >= 2, isGuest: playerId === host,
    })),
  };
  setGame(code, gs);
  registerConnection(code, host, ws);
  _openRematchVote(gs);
});

afterEach(() => {
  clearRematch(code);
  _clearAll();
  jest.clearAllTimers();
});

it('requires a human vote, the current round and its host before claiming a deal', async () => {
  await handleRematchInitiate(code, host, 'round', ws);
  expect(JSON.parse(ws.send.mock.lastCall[0]).code).toBe('REMATCH_NOT_READY');
  await handleRematchVote(code, 'other', true, ws);
  expect(getVoteSummary(code)).toMatchObject({ hostPlayerId: host, majorityReached: true });
  await handleRematchInitiate(code, host, 'stale-round', ws);
  expect(JSON.parse(ws.send.mock.lastCall[0]).code).toBe('REMATCH_NOT_READY');
  await handleRematchInitiate(code, 'other', 'round', ws);
  expect(JSON.parse(ws.send.mock.lastCall[0]).code).toBe('HOST_ONLY');
  expect(db.from).not.toHaveBeenCalled();
});

it('restores an approved ballot after the deadline and accepts no further votes', async () => {
  await handleRematchVote(code, 'other', true, ws);
  const approved = getVoteSummary(code);
  expect(db.rpc).toHaveBeenCalledWith('approve_game_rematch', {
    p_round_id: 'round', p_room_id: 'room', p_votes: approved.votes,
  });
  clearRematch(code);
  jest.advanceTimersByTime(REMATCH_VOTE_TIMEOUT_MS + 1);
  _openRematchVote(gs);
  await handleRematchVote(code, 'other', false, ws);
  expect(getVoteSummary(code)).toEqual(approved);
});

describe('an approved rematch without its host', () => {
  const table = {};

  beforeEach(() => {
    gs.players[2] = { playerId: 'undecided', seatIndex: 2, isBot: false, isGuest: true };
    clearRematch(code);
    _openRematchVote(gs);
    removeConnection(code, host);
    for (const id of ['undecided', 'other']) {
      table[id] = { readyState: 1, send: jest.fn() };
      registerConnection(code, id, table[id]);
    }
  });

  it('goes to a player who voted for it and is still at the table', async () => {
    await handleRematchVote(code, 'other', true, table.other);
    jest.advanceTimersByTime(9_999);
    expect(getVoteSummary(code).hostPlayerId).toBe(host);
    jest.advanceTimersByTime(1);
    expect(gs.hostPlayerId).toBe('other');
    for (const seat of Object.values(table)) {
      expect(JSON.parse(seat.send.mock.lastCall[0]))
        .toMatchObject({ type: 'rematch_vote_update', majorityReached: true, hostPlayerId: 'other' });
    }
  });

  it('goes to anybody at the table when the players who voted for it have left too', async () => {
    await handleRematchVote(code, 'other', true, table.other);
    removeConnection(code, 'other');
    jest.advanceTimersByTime(10_000);
    expect(getVoteSummary(code).hostPlayerId).toBe('undecided');
  });

  it('stays with a host who is back in time', async () => {
    await handleRematchVote(code, 'other', true, table.other);
    jest.advanceTimersByTime(5_000);
    registerConnection(code, host, ws);
    jest.advanceTimersByTime(60_000);
    expect(getVoteSummary(code).hostPlayerId).toBe(host);
  });

  it('stays with the host while the vote is open', () => {
    jest.advanceTimersByTime(REMATCH_VOTE_TIMEOUT_MS - 1);
    expect(getVoteSummary(code)).toMatchObject({ hostPlayerId: host, majorityReached: false });
  });
});

describe('host connection while the rematch claim is in flight', () => {
  let row;
  let releaseClaim;

  beforeEach(async () => {
    Object.assign(gs, { variant: 'remove_7s', playerCount: 6 });
    gs.players.forEach(player => Object.assign(player, { teamId: player.seatIndex % 2 + 1, displayName: player.playerId }));
    row = { code, status: 'completed', game_generation: undefined };
    let hold = new Promise(resolve => { releaseClaim = resolve; });
    db.from = jest.fn(table => {
      if (table === 'user_profiles') {
        const query = { select: () => query, eq: () => query, in: async () => ({ data: [] }) };
        return query;
      }
      return {
        update(changes) {
          const filters = {};
          const apply = () => {
            if (!Object.entries(filters).every(([column, value]) => row[column] === value)) return { data: null, error: null };
            Object.assign(row, changes);
            return { data: { code, memory_hints_enabled: true }, error: null };
          };
          const query = {
            eq: (column, value) => { filters[column] = value; return query; },
            select: () => query,
            maybeSingle: async () => {
              await hold;
              hold = null;
              return apply();
            },
            then: (resolve, reject) => Promise.resolve().then(apply).then(resolve, reject),
          };
          return query;
        },
      };
    });
    await handleRematchVote(code, 'other', true, ws);
  });

  it('keeps the finished game and the vote when the host leaves, then starts once the host is back', async () => {
    const initiating = handleRematchInitiate(code, host, 'round', ws);
    ws.readyState = 3;
    releaseClaim();
    await initiating;

    expect(getGame(code)).toBe(gs);
    expect(row).toMatchObject({ status: 'completed', game_start_id: null });
    expect(getVoteSummary(code)).toMatchObject({ majorityReached: true, roundId: 'round' });

    const returned = { readyState: 1, send: jest.fn() };
    registerConnection(code, host, returned);
    await handleRematchInitiate(code, host, 'round', returned);
    expect(getGame(code)).not.toBe(gs);
    expect(getGame(code).players).toContainEqual(expect.objectContaining({ playerId: host, isBot: false }));
    expect(returned.send.mock.calls.map(([json]) => JSON.parse(json).type)).toContain('game_init');
  });

  it('deals for the player who took over from an absent host and puts the room in their name', async () => {
    removeConnection(code, host);
    const friend = { readyState: 1, send: jest.fn() };
    registerConnection(code, 'other', friend);
    clearRematch(code);
    delete gs.rematchWindow.approvedVotes;
    _openRematchVote(gs);
    await handleRematchVote(code, 'other', true, friend);
    jest.advanceTimersByTime(10_000);
    releaseClaim();
    await handleRematchInitiate(code, 'other', 'round', friend);
    expect(getGame(code)).not.toBe(gs);
    expect(getGame(code).hostPlayerId).toBe('other');
    expect(row).toMatchObject({ host_user_id: 'other', host_guest_id: null });
    expect(getGame(code).players.filter(player => player.neverJoined).map(player => player.playerId)).toEqual([host]);
  });

  it('deals to the new socket when the host reconnects during the claim', async () => {
    const initiating = handleRematchInitiate(code, host, 'round', ws);
    ws.readyState = 3;
    const returned = { readyState: 1, send: jest.fn() };
    registerConnection(code, host, returned);
    releaseClaim();
    await initiating;

    expect(getGame(code)).not.toBe(gs);
    expect(returned.send.mock.calls.map(([json]) => JSON.parse(json).type)).toContain('game_init');
  });
});

it('refuses to deal a roster with people in it but without its host', async () => {
  const seats = [
    { playerId: 'other', seatIndex: 0, teamId: 1, isBot: false },
    ...[1, 2, 3, 4, 5].map(seatIndex => ({ playerId: `bot_${seatIndex}`, seatIndex, teamId: seatIndex % 2 + 1, isBot: true })),
  ];
  const options = { roomCode: 'NOHOST', roomId: 'room', variant: 'remove_7s', playerCount: 6, hostPlayerId: host, seats };
  await expect(startGame(options, {})).rejects.toThrow('The host is not seated in this roster');
});
