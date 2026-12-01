import { expandGameMessage } from '@/lib/gameUpdates';

const ask = { type: 'ask_result', askerId: 'p0', targetId: 'p1', cardId: '4_s', success: true,
  newTurnPlayerId: 'p0', lastMove: 'Alice got a card', voiceEventId: 'voice', serverTime: 42,
  batchCardIds: ['4_s', '5_s'], animation: { checkMs: 100, replyMs: 200, motionMs: 300 } };

it('expands a combined ask without changing the animation/voice payload', () => {
  expect(expandGameMessage({ ...ask, update: { state: { askHandoffFrom: 'p0' }, players: [{ playerId: 'p0', cardCount: 5 }] } }, false)).toEqual([
    { type: 'game_delta', state: { askHandoffFrom: 'p0', currentTurnPlayerId: 'p0', lastMove: ask.lastMove,
      lastMoveDetails: { type: 'ask', askerId: 'p0', targetId: 'p1', cardId: '4_s', success: true } }, players: [{ playerId: 'p0', cardCount: 5 }] }, ask,
  ]);
});

it('appends exact spectator history once and never sends it to player consumers', () => {
  const wire = { ...ask, update: {}, moveTs: 123 };
  const messages = expandGameMessage(wire, true);
  expect(messages[2]).toEqual({ type: 'spectator_delta', moveHistory: [{ type: 'ask', ts: 123, message: ask.lastMove,
    move: { type: 'ask', askerId: 'p0', targetId: 'p1', cardId: '4_s', success: true } }] });
  expect(expandGameMessage(wire, false)).toHaveLength(2);
});

it.each([false, true])('expands incorrect and forced declarations, timedOut=%s', timedOut => {
  const result = { type: 'declaration_result', declarerId: 'p0', halfSuitId: 'low_s', correct: false,
    winningTeam: 2, newTurnPlayerId: 'p2', lastMove: 'Failed declaration', assignment: null, ...(timedOut && { timedOut }) };
  const failure = { wrongAssignmentDiffs: [], actualHolders: { '4_s': 'p1' } };
  const messages = expandGameMessage({ ...result, update: { state: { scores: { team1: 0, team2: 1 } } }, moveTs: 321,
    ...(!timedOut && { failure }) }, true);
  expect(messages[0].state).toMatchObject({ currentTurnPlayerId: 'p2', lastMoveDetails: {
    type: 'declaration', declarerId: 'p0', halfSuitId: 'low_s', correct: false, winningTeam: 2, timedOut } });
  expect(messages[1]).toEqual(result);
  expect(messages[2]).toMatchObject({ moveHistory: [{ ts: 321, move: { timedOut } }] });
  if (!timedOut) expect(messages[3]).toEqual({ type: 'declarationFailed', declarerId: 'p0', halfSuitId: 'low_s',
    winningTeam: 2, assignment: null, lastMove: result.lastMove, ...failure });
});

it('passes legacy frames and unknown future messages through unchanged', () => {
  for (const message of [ask, { type: 'game_delta', state: { botDelayMs: 1000 } }, { type: 'heartbeat' }, { type: 'future', update: {} }]) {
    expect(expandGameMessage(message, true)).toEqual([message]);
  }
});
