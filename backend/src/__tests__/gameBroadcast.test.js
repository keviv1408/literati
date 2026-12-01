'use strict';

const { createGameState, serializePublicState, serializePlayers, serializeSpectatorMoveHistory } = require('../game/gameState');
const { applyAsk, applyDeclaration, applyForcedFailedDeclaration } = require('../game/gameEngine');
const { registerConnection, _clearAll } = require('../game/gameStore');
const { enableCompactUpdates, sendGameInit, sendSpectatorInit, broadcastMoveResult, broadcastStateUpdate } = require('../game/gameBroadcast');

let gs;
function _socket(id, version = 'delta-v2', spectator = false) {
  const ws = { readyState: 1, send: jest.fn() };
  if (version) enableCompactUpdates(ws, version);
  registerConnection(gs.roomCode, id, ws);
  if (spectator) sendSpectatorInit(gs, ws);
  else sendGameInit(gs, id, ws);
  ws.send.mockClear();
  return ws;
}
function _messages(ws) { return ws.send.mock.calls.map(([frame]) => JSON.parse(frame)); }
function _ask(targetId = 'p1', cardId = '4_s') {
  const result = { type: 'ask_result', askerId: 'p0', targetId, cardId,
    ...applyAsk(gs, 'p0', targetId, cardId) };
  gs.askHandoff = { askerId: 'p0' };
  broadcastMoveResult(gs, result, result.success ? new Set(['p0', targetId]) : new Set());
  return result;
}
beforeEach(() => {
  gs = createGameState({ roomCode: 'DELTAV', roomId: 'delta', variant: 'remove_7s', playerCount: 6,
    seats: Array.from({ length: 6 }, (_, i) => ({ playerId: `p${i}`, displayName: `Player ${i}`, teamId: i % 2 + 1, seatIndex: i, avatarId: null, isBot: false, isGuest: true })) });
  gs.hands = new Map([
    ['p0', new Set(['1_s', '2_s', '3_s', '8_h'])], ['p1', new Set(['4_s', '9_h'])],
    ['p2', new Set(['5_s', '6_s'])], ['p3', new Set(['10_h'])],
    ['p4', new Set(['11_h'])], ['p5', new Set(['12_h'])],
  ]);
  gs.currentTurnPlayerId = 'p0';
});
afterEach(_clearAll);

it.each([true, false])('sends each public ask once to six seats and a spectator, success=%s', success => {
  const players = Array.from({ length: 6 }, (_, i) => _socket(`p${i}`));
  const spectator = _socket('watcher', 'delta-v2', true);
  const result = _ask(success ? 'p1' : 'p3');
  for (const [i, ws] of players.entries()) {
    const messages = _messages(ws);
    expect(messages.map(m => m.type)).toEqual(success && i < 2 ? ['ask_result', 'hand_update'] : ['ask_result']);
    const event = messages[0];
    expect(event.update.state).toEqual({ askHandoffFrom: 'p0' });
    expect(event.update.players).toEqual(success ? [{ playerId: 'p0', cardCount: 5 }, { playerId: 'p1', cardCount: 1 }] : undefined);
    expect(event).not.toHaveProperty('moveTs');
    expect(event).not.toHaveProperty('hands');
    expect(event).not.toHaveProperty('moveHistory');
    expect(event.lastMove).toBe(result.lastMove);
    expect(event.update.state).not.toHaveProperty('lastMoveDetails');
  }
  const messages = _messages(spectator);
  expect(messages.map(m => m.type)).toEqual(success ? ['ask_result', 'spectator_delta'] : ['ask_result']);
  expect(messages[0].moveTs).toBe(gs.moveHistory[0].ts);
  if (success) expect(messages[1]).toEqual({ type: 'spectator_delta', hands: { p0: [...gs.hands.get('p0')], p1: [...gs.hands.get('p1')] } });
});

it('keeps legacy and delta-v1 results and updates unchanged beside v2', () => {
  const legacy = _socket('p0', null);
  const v1 = _socket('p1', 'delta-v1');
  const v2 = _socket('p2');
  const result = _ask();
  expect(_messages(legacy)).toEqual([result, { type: 'game_state', state: serializePublicState(gs) }, { type: 'game_players', players: serializePlayers(gs) }, { type: 'hand_update', hand: [...gs.hands.get('p0')] }]);
  expect(_messages(v1).map(m => m.type)).toEqual(['ask_result', 'game_delta', 'hand_update']);
  expect(_messages(v1)[0]).toEqual(result);
  expect(_messages(v2).map(m => m.type)).toEqual(['ask_result']);
});

it.each([false, true])('combines declarations including forced failure=%s with exact public history', forced => {
  const player = _socket('p0');
  const spectator = _socket('watcher', 'delta-v2', true);
  const assignment = { '1_s': 'p0', '2_s': 'p0', '3_s': 'p0', '4_s': 'p0', '5_s': 'p2', '6_s': 'p2' };
  const applied = forced ? applyForcedFailedDeclaration(gs, 'p0', 'low_s') : applyDeclaration(gs, 'p0', 'low_s', assignment);
  const result = { type: 'declaration_result', declarerId: 'p0', halfSuitId: 'low_s', correct: false,
    winningTeam: applied.winningTeam, newTurnPlayerId: applied.newTurnPlayerId, lastMove: applied.lastMove,
    ...(forced && { timedOut: true }), assignment: forced ? null : assignment };
  broadcastMoveResult(gs, result, new Set(['p0', 'p1', 'p2']));
  expect(_messages(player)[0].update.state).not.toHaveProperty('lastMove');
  expect(_messages(player)[0].update.state).not.toHaveProperty('lastMoveDetails');
  expect(_messages(spectator)[0].moveTs).toBe(serializeSpectatorMoveHistory(gs)[0].ts);
  expect(_messages(spectator).find(m => m.type === 'spectator_delta')).not.toHaveProperty('moveHistory');
});

it('keeps different connection baselines and restores full player and spectator state on reconnect', () => {
  const earlier = _socket('p0');
  gs.botDelayMs += 100;
  const later = _socket('p1');
  _ask();
  expect(_messages(earlier)[0].update.state.botDelayMs).toBe(gs.botDelayMs);
  expect(_messages(later)[0].update.state).not.toHaveProperty('botDelayMs');
  sendGameInit(gs, 'p0', earlier);
  expect(_messages(earlier).at(-1)).toMatchObject({ type: 'game_init', myHand: [...gs.hands.get('p0')], gameState: serializePublicState(gs), players: serializePlayers(gs) });
  const spectator = _socket('watcher', 'delta-v2', true);
  sendSpectatorInit(gs, spectator);
  expect(_messages(spectator).at(-1).moveHistory).toEqual(serializeSpectatorMoveHistory(gs));
  earlier.send.mockClear();
  delete gs.askHandoff;
  broadcastStateUpdate(gs);
  expect(_messages(earlier)).toEqual([{ type: 'game_delta', state: { askHandoffFrom: null } }]);
});
