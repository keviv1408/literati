jest.useFakeTimers();

const { _openRematchVote, handleRematchVote, handleRematchInitiate } = require('../game/gameSocketServer');
const { _clearAll, setGame, registerConnection } = require('../game/gameStore');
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
