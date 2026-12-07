'use strict';

const { _setSupabaseClient } = require('../db/supabase');
const { _clearAll, getGame, registerConnection, setGame } = require('../game/gameStore');
const { createGameState } = require('../game/gameState');
const { allHalfSuitIds, buildHalfSuitMap } = require('../game/halfSuits');
const { addToReclaimQueue, removeFromReclaimQueue } = require('../game/disconnectStore');
const { clearRematch } = require('../game/rematchStore');
const {
  _clearAllReconnectWindows, _executeReclaim, _startReconnectWindow, cancelBotTimer, cancelTurnTimer,
  handleChooseNextTurn, handleDeclare, handlePassTurn, RECONNECT_WINDOW_MS,
  scheduleBotTurnIfNeeded, scheduleTurnTimerIfNeeded,
} = require('../game/gameSocketServer');

const { decideBotMove, completeBotFromPartial } = require('../game/botLogic');

jest.mock('../game/botLogic', () => ({
  ...jest.requireActual('../game/botLogic'),
  decideBotMove: jest.fn(), completeBotFromPartial: jest.fn(),
}));

const ROOM = 'TIMING';
let gs;
let ws;
let frames;
let rpc;

function _pauseSave() {
  let release;
  const started = new Promise(resolve => {
    rpc.mockImplementationOnce(() => new Promise(finish => {
      release = () => finish({ error: null });
      resolve();
    }));
  });
  return { started, release: () => release() };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  rpc = jest.fn().mockResolvedValue({ error: null });
  _setSupabaseClient({ rpc });
  const seats = Array.from({ length: 6 }, (_, i) => ({
    playerId: 'p' + i, displayName: 'Player ' + i, seatIndex: i, teamId: i % 2 + 1,
    isGuest: true, isBot: false,
  }));
  gs = createGameState({ roomCode: ROOM, roomId: 'room-timing', variant: 'remove_7s', playerCount: 6, seats });
  gs.currentTurnPlayerId = 'p0';
  setGame(ROOM, gs);
  frames = [];
  ws = { readyState: 1, send: data => frames.push(JSON.parse(data)), close: jest.fn() };
  registerConnection(ROOM, 'p0', ws);
});

afterEach(() => {
  _clearAllReconnectWindows();
  cancelTurnTimer(ROOM);
  cancelBotTimer(ROOM);
  clearRematch(ROOM);
  _clearAll();
  _setSupabaseClient(null);
  jest.useRealTimers();
});

test('a reconnect expiry queued during the final save leaves the completed game connected', async () => {
  for (const id of allHalfSuitIds().filter(id => id !== 'low_s')) {
    gs.declaredSuits.set(id, { teamId: 1, declaredBy: 'p0' });
  }
  gs.scores.team1 = 7;
  const cards = buildHalfSuitMap(gs.variant).get('low_s');
  for (const hand of gs.hands.values()) hand.clear();
  gs.hands.set('p0', new Set(cards));
  _startReconnectWindow(gs, gs.players[1]);
  await jest.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS - 100);
  const pending = _pauseSave();
  const action = handleDeclare(ROOM, 'p0', 'low_s', Object.fromEntries(cards.map(card => [card, 'p0'])), ws);
  await pending.started;
  await jest.advanceTimersByTimeAsync(100);
  expect(gs.players[1].botReplacedAt).toBeDefined();
  rpc.mockResolvedValue({ error: new Error('room already completed') });
  pending.release();
  await action;
  await jest.advanceTimersByTimeAsync(0);
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(['complete_game_update']);
  expect(getGame(ROOM)?.status).toBe('completed');
  expect(frames.some(frame => frame.type === 'game_over')).toBe(true);
  expect(ws.close).not.toHaveBeenCalled();
});

test.each(['ask', 'declare'])('a queued bot %s cannot take a reclaimed human turn', async action => {
  gs.players[0].isBot = true;
  gs.players[1].isBot = true;
  for (const hand of gs.hands.values()) hand.clear();
  const cards = buildHalfSuitMap(gs.variant).get('low_s');
  gs.hands.set('p0', new Set(action === 'declare' ? cards : ['1_s']));
  gs.hands.set('p1', new Set(['8_h']));
  gs.hands.set('p3', new Set(action === 'declare' ? ['8_d'] : ['3_s']));
  decideBotMove.mockReturnValue(action === 'ask'
    ? { action, targetId: 'p3', cardId: '3_s' }
    : { action, halfSuitId: 'low_s', assignment: Object.fromEntries(cards.map(card => [card, 'p0'])) });
  scheduleBotTurnIfNeeded(gs);
  const pending = _pauseSave();
  addToReclaimQueue(ROOM, 'p1');
  addToReclaimQueue(ROOM, 'p0');
  const earlier = _executeReclaim(gs, 'p1');
  await pending.started;
  const reclaim = _executeReclaim(gs, 'p0');
  await jest.advanceTimersByTimeAsync(gs.botDelayMs);
  pending.release();
  await Promise.all([earlier, reclaim]);
  await jest.advanceTimersByTimeAsync(0);
  expect(gs.players[0].isBot).toBe(false);
  expect(gs.moveHistory).toEqual([]);
  expect(frames.some(frame => frame.type === 'turn_timer' && frame.playerId === 'p0')).toBe(true);
});

test('leaves a seat with the bot if its waiting player disconnects before the reclaim can run', async () => {
  for (const seat of gs.players.slice(0, 2)) {
    seat.isBot = true;
    addToReclaimQueue(ROOM, seat.playerId);
  }
  const pending = _pauseSave();
  const earlier = _executeReclaim(gs, 'p1');
  await pending.started;
  const reclaim = _executeReclaim(gs, 'p0');
  removeFromReclaimQueue(ROOM, 'p0');
  pending.release();
  await Promise.all([earlier, reclaim]);
  expect(gs.players[0].isBot).toBe(true);
  expect(rpc).toHaveBeenCalledTimes(1);
});

test('a human who exhausts their own clock still receives the automatic move', async () => {
  gs.hands.set('p0', new Set(['1_s']));
  gs.hands.set('p1', new Set(['2_s']));
  completeBotFromPartial.mockReturnValue({ action: 'ask', targetId: 'p1', cardId: '2_s' });
  scheduleTurnTimerIfNeeded(gs);
  const deadline = frames.find(frame => frame.type === 'turn_timer').expiresAt;
  await jest.advanceTimersByTimeAsync(deadline - Date.now());
  expect(gs.players[0].isBot).toBe(false);
  expect(frames.find(frame => frame.type === 'ask_result')).toMatchObject({ askerId: 'p0', success: true });
});

test.each([
  ['choose_next_turn', () => handleChooseNextTurn(ROOM, 'p0', 'p2', ws)],
  ['pass_turn', () => handlePassTurn(ROOM, 'p0', 2, ws)],
])('%s retires the old clock while the new turn is being saved', async (_, transfer) => {
  scheduleTurnTimerIfNeeded(gs);
  const oldDeadline = frames.find(frame => frame.type === 'turn_timer').expiresAt;
  await jest.advanceTimersByTimeAsync(oldDeadline - Date.now() - 100);
  const pending = _pauseSave();
  const action = transfer();
  await pending.started;
  await jest.advanceTimersByTimeAsync(oldDeadline - Date.now());
  expect(frames.some(frame => frame.type === 'bot_takeover')).toBe(false);
  expect(gs.currentTurnPlayerId).toBe('p0');
  pending.release();
  await action;
  expect(gs.currentTurnPlayerId).toBe('p2');
  expect(frames.filter(frame => frame.type === 'turn_timer').map(frame => frame.playerId)).toEqual(['p0', 'p2']);
});
