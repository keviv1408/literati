'use strict';

const { createGameState, serializePublicState, buildPersistedSnapshot, restoreGameState } = require('../game/gameState');
const { applyAsk, applyDeclaration, applyForcedFailedDeclaration } = require('../game/gameEngine');
const { viewFor } = require('../safety/views');

function _game() {
  const gs = createGameState({ roomCode: 'MOVES1', roomId: 'moves', variant: 'remove_7s', playerCount: 6,
    seats: Array.from({ length: 6 }, (_, i) => ({ playerId: `p${i}`, displayName: `Player ${i}`, teamId: i % 2 + 1, seatIndex: i })) });
  gs.hands = new Map([
    ['p0', new Set(['1_s', '2_s', '3_s', '8_h'])], ['p1', new Set(['4_s', '9_h'])],
    ['p2', new Set(['5_s', '6_s'])], ['p3', new Set(['10_h'])],
    ['p4', new Set(['11_h'])], ['p5', new Set(['12_h'])],
  ]);
  return gs;
}

it('restores the latest public ask facts without hands or internal history fields', () => {
  const gs = _game();
  applyAsk(gs, 'p0', 'p1', '9_h');
  gs.moveHistory[0].privateNote = 'secret';
  const restored = restoreGameState(buildPersistedSnapshot(gs));
  const details = serializePublicState(restored, viewFor('viewer', restored.players)).lastMoveDetails;
  expect(details).toEqual({ type: 'ask', askerId: 'p0', targetId: 'p1', cardId: '9_h', success: true });
});

it.each([false, true])('restores declaration facts with timedOut=%s without exposing assignments', (timedOut) => {
  const gs = _game();
  if (timedOut) applyForcedFailedDeclaration(gs, 'p0', 'low_s');
  else applyDeclaration(gs, 'p0', 'low_s', { '1_s': 'p0', '2_s': 'p0', '3_s': 'p0', '4_s': 'p0', '5_s': 'p2', '6_s': 'p2' });
  const restored = restoreGameState(buildPersistedSnapshot(gs));
  expect(serializePublicState(restored, viewFor('viewer', restored.players)).lastMoveDetails).toEqual({
    type: 'declaration', declarerId: 'p0', halfSuitId: 'low_s', correct: false, winningTeam: 2, timedOut,
  });
});

it('falls back to the legacy string for old snapshots and exceptional messages', () => {
  const gs = _game();
  gs.lastMove = 'Legacy move';
  expect(serializePublicState(gs, viewFor('viewer', gs.players)).lastMoveDetails).toBeNull();
  applyAsk(gs, 'p0', 'p1', '9_h');
  gs.lastMove = 'All human players disconnected, so the game was abandoned.';
  gs.status = 'abandoned';
  expect(serializePublicState(gs, viewFor('viewer', gs.players)).lastMoveDetails).toBeNull();
  gs.status = 'active';
  expect(serializePublicState(gs, viewFor('viewer', gs.players)).lastMoveDetails).toBeNull();
});

it('restores a member nickname in the roster and last move without changing the saved hand', () => {
  const gs = _game();
  applyAsk(gs, 'p0', 'p1', '9_h');
  const snapshot = buildPersistedSnapshot(gs);
  const restored = restoreGameState(snapshot, gs.roomCode, gs.roomId, new Map([['p0', 'New Nick']]));
  expect(restored.players[0].displayName).toBe('New Nick');
  expect(restored.hands.get('p0')).toEqual(gs.hands.get('p0'));
  expect(restored.lastMove).toBe(gs.lastMove.replace('Player 0', 'New Nick'));
  expect(serializePublicState(restored, viewFor('viewer', restored.players)).lastMoveDetails).toEqual(serializePublicState(gs, viewFor('viewer', gs.players)).lastMoveDetails);
  expect(snapshot.players[0].displayName).toBe('Player 0');
});
