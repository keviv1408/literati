jest.useFakeTimers();

const { _openRematchVote, handleRematchVote, handleRematchInitiate, startGame } = require('../game/gameSocketServer');
const { _clearAll, setGame, getGame, registerConnection } = require('../game/gameStore');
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
