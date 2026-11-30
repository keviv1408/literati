'use strict';

const { _setSupabaseClient } = require('../db/supabase');
const { _clearAll, getGame, registerConnection, setGame } = require('../game/gameStore');
const { createGameState } = require('../game/gameState');
const { allHalfSuitIds, buildHalfSuitMap } = require('../game/halfSuits');
const { clearRematch } = require('../game/rematchStore');
const {
  _clearAllReconnectWindows, _startReconnectWindow, cancelBotTimer, cancelTurnTimer,
  handleDeclare, RECONNECT_WINDOW_MS,
} = require('../game/gameSocketServer');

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
  const pending = _pauseSave();
  const action = handleDeclare(ROOM, 'p0', 'low_s', Object.fromEntries(cards.map(card => [card, 'p0'])), ws);
  await pending.started;
  await jest.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS);
  expect(gs.players[1].botReplacedAt).toBeDefined();
  rpc.mockResolvedValue({ error: new Error('room already completed') });
  pending.release();
  await action;
  await jest.advanceTimersByTimeAsync(0);
  expect(rpc.mock.calls.filter(([name]) => name === 'save_game_update')).toHaveLength(1);
  expect(getGame(ROOM)?.status).toBe('completed');
  expect(frames.some(frame => frame.type === 'game_over')).toBe(true);
  expect(ws.close).not.toHaveBeenCalled();
});
