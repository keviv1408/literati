'use strict';

const { decideHardMove } = require('../game/botHard');
const { decideBotMove, updateKnowledgeAfterAsk } = require('../game/botLogic');
const { applyAsk, validateAsk, validateDeclaration } = require('../game/gameEngine');
const { buildHalfSuitMap } = require('../game/halfSuits');

const suits = buildHalfSuitMap('remove_7s');

function _state(fixed, open = [...suits.keys()]) {
  const players = Array.from({ length: 6 }, (_, i) => ({
    playerId: String(i), teamId: i % 2 + 1, isBot: true, seatIndex: i,
  }));
  const hands = new Map(players.map(p => [p.playerId, new Set(fixed[p.playerId])]));
  const deck = open.flatMap(id => suits.get(id));
  const dealt = new Set([...hands.values()].flatMap(h => [...h]));
  const otherHands = [...hands.values()].slice(1);
  for (const card of deck.filter(c => !dealt.has(c))) {
    const smallest = otherHands.reduce((a, b) => a.size <= b.size ? a : b);
    smallest.add(card);
  }
  return { players, hands, status: 'active', currentTurnPlayerId: '0', variant: 'remove_7s',
    declaredSuits: new Map([...suits.keys()].filter(s => !open.includes(s)).map(s => [s, {}])),
    botKnowledge: new Map(), botHalfSuitPresence: new Map(), moveHistory: [] };
}

function _know(gs, seat, ids) {
  gs.botKnowledge.set(seat, new Map(ids.map(id => [id, true])));
}

test('collects all three provable hearts from the dangerous player and declares', () => {
  const gs = _state({ 0: ['2_h', '3_h', '6_h', '13_d'], 1: ['1_h','4_h','5_h'] });
  _know(gs, '1', ['4_h','5_h']);
  gs.botHalfSuitPresence.set('1', new Map([['low_h', 3]]));
  const remaining = new Set(['1_h', '4_h', '5_h']);
  while (remaining.size) {
    const move = decideHardMove(gs, '0');
    expect(move).toMatchObject({ action: 'ask', targetId: '1' });
    expect(new Set(move.knownAskCardIds)).toEqual(remaining);
    expect(move.knownAskCardIds[0]).toBe(move.cardId);
    expect(remaining.delete(move.cardId)).toBe(true);
    expect(validateAsk(gs, '0', move.targetId, move.cardId).valid).toBe(true);
    const { success } = applyAsk(gs, '0', move.targetId, move.cardId);
    expect(success).toBe(true);
    updateKnowledgeAfterAsk(gs, '0', move.targetId, move.cardId, success);
  }
  const claim = decideHardMove(gs, '0');
  expect(claim).toMatchObject({ action: 'declare', halfSuitId: 'low_h' });
  expect(validateDeclaration(gs, '0', claim.halfSuitId, claim.assignment).valid).toBe(true);
});

test('Hard asks another opponent for a rank it already revealed missing when the odds are equal', () => {
  const gs = _state({
    0: ['5_c', '3_c'], 1: ['1_c', '1_h'], 2: ['5_h', '2_c'],
    3: ['3_h', '2_h'], 4: ['4_h', '4_c'], 5: ['6_c', '6_h'],
  }, ['low_h', 'low_c']);
  for (const [asker, target, card, expectedHit] of [
    ['0', '5', '6_c', true],
    ['0', '5', '2_c', false],
    ['5', '0', '2_h', false],
  ]) {
    expect(validateAsk(gs, asker, target, card).valid).toBe(true);
    const { success } = applyAsk(gs, asker, target, card);
    expect(success).toBe(expectedHit);
    updateKnowledgeAfterAsk(gs, asker, target, card, success);
  }

  const random = jest.spyOn(Math, 'random').mockReturnValue(0.99);
  try {
    const move = decideHardMove(gs, '0');
    expect(move).toMatchObject({ action: 'ask', targetId: '1', cardId: '2_c' });
    expect(validateAsk(gs, '0', move.targetId, move.cardId).valid).toBe(true);
  } finally {
    random.mockRestore();
  }
});

test('Easy asks for one card even after the opponent publicly collects two', () => {
  const gs = _state({ 0: ['8_d'], 1: ['9_d', '10_d'] });
  _know(gs, '1', ['9_d', '10_d']);
  gs.moveHistory = ['9_d', '10_d'].map(cardId => ({
    type: 'ask', askerId: '1', targetId: '2', cardId, success: true,
  }));
  const move = decideBotMove(gs, '0', 'easy');
  expect(move).toMatchObject({ action: 'ask', targetId: '1' });
  expect(['9_d', '10_d']).toContain(move.cardId);
  expect(move.knownAskCardIds).toBeUndefined();
});

test.each(['medium', 'hard'])('%s groups only ranks it can identify in this opponent’s half-suit', level => {
  const gs = _state({ 0: ['8_d'], 1: ['9_d', '10_d', '11_d', '9_h', '1_c'], 3: ['13_d', '2_c'] });
  _know(gs, '1', ['9_d', '10_d', '11_d', '9_h']);
  _know(gs, '3', ['13_d']);
  gs.moveHistory = ['11_d', '1_s', '2_s', '3_s', '4_s', '9_d', '10_d'].map(cardId => ({
    type: 'ask', askerId: '1', targetId: '2', cardId, success: cardId.endsWith('_d'),
  }));
  const random = jest.spyOn(Math, 'random').mockReturnValue(0.99);
  try {
    const move = decideBotMove(gs, '0', level);
    expect(move).toMatchObject({ action: 'ask', targetId: '1' });
    expect(new Set(move.knownAskCardIds)).toEqual(new Set(['9_d', '10_d', '11_d']));
    expect(move.cardId).toBe(move.knownAskCardIds[0]);
    gs.hands.get('1').delete('1_c');
    gs.hands.get('3').delete('2_c');
    gs.hands.get('1').add('2_c');
    gs.hands.get('3').add('1_c');
    expect(decideBotMove(gs, '0', level)).toEqual(move);
  } finally {
    random.mockRestore();
  }
});

test.each(['easy', 'medium', 'hard'])('%s leaves an uncertain opening ask as a single card', level => {
  const gs = _state({ 0: ['8_d'], 1: ['9_d', '10_d', '11_d'] });
  const move = decideBotMove(gs, '0', level);
  expect(move.action).toBe('ask');
  expect(move.knownAskCardIds).toBeUndefined();
});

test('locks a player out even when asking about another suit', () => {
  const gs = _state({ 0: ['13_d'], 1: ['1_h','2_h','3_h','4_h'] });
  _know(gs, '1', ['2_h','3_h','4_h']);
  gs.botHalfSuitPresence.set('1', new Map([['low_h', 4]]));
  expect(['3','5']).toContain(decideHardMove(gs, '0').targetId);
});

test('identifies the last heart from a teammate’s one-card hand and public suit presence', () => {
  const gs = _state({ 0: ['1_h','2_h','3_h','4_h','5_h'], 2: ['6_h'] }, ['low_h']);
  gs.botHalfSuitPresence.set('2', new Map([['low_h', 1]]));
  const move = decideHardMove(gs, '0');
  expect(move).toMatchObject({ action: 'declare', halfSuitId: 'low_h', assignment: { '6_h': '2' } });
  expect(validateDeclaration(gs, '0', move.halfSuitId, move.assignment).valid).toBe(true);
});

test('deduces a claim when opponent hand sizes are fully committed to another suit', () => {
  const gs = _state({
    0: ['1_h','2_h','3_h','4_h','5_h','1_s'], 2: ['6_h','2_s'],
    1: ['3_s','4_s'], 3: ['5_s','6_s'],
  }, ['low_h','low_s']);
  gs.botKnowledge.set('2', new Map(['3_s','4_s','5_s','6_s'].map(id => [id, false])));
  expect(decideHardMove(gs, '0')).toMatchObject({
    action: 'declare', halfSuitId: 'low_h', assignment: { '6_h': '2' },
  });
});

test('retains a safe but ambiguously assigned half-suit while another suit offers a steal', () => {
  const gs = _state({ 0: ['1_h','2_h','3_h','4_h','1_s'], 1: ['2_s'],
    2: ['5_h'], 4: ['6_h'] }, ['low_h','low_s']);
  for (const opponent of ['1','3','5']) {
    gs.botKnowledge.set(opponent, new Map([['5_h',false],['6_h',false]]));
  }
  gs.botKnowledge.get('1').set('2_s',true);
  expect(decideHardMove(gs, '0')).toMatchObject({ action: 'ask', cardId: '2_s', targetId: '1' });
});

test('signals a protected split suit while other players can act, then resolves a stale table', () => {
  const gs = _state({ 0: ['1_h','2_h','3_h','4_h'], 2: ['5_h'], 4: ['6_h'] }, ['low_h','low_s']);
  for (const opponent of ['1','3','5']) {
    gs.botKnowledge.set(opponent, new Map([['5_h', false], ['6_h', false]]));
  }
  expect(decideHardMove(gs, '0')).toMatchObject({
    action: 'ask', botAskNarration: { reason: 'signal_probe' },
  });
  gs.botKnowledge.set('0', new Map([['5_h', false], ['6_h', false]]));
  gs.moveHistory = Array.from({ length: 12 }, (_, i) => ({
    type: 'ask', askerId: String(i % 2), targetId: String(1 - i % 2),
    cardId: i % 2 ? '2_s' : '5_h', success: false,
  }));
  const remainingOpponent = decideHardMove(gs, '0');
  expect(remainingOpponent.action).toBe('ask');
  expect(['3', '5']).toContain(remainingOpponent.targetId);
  for (const targetId of ['3', '5']) {
    gs.moveHistory.push({ type: 'ask', askerId: '0', targetId, cardId: '5_h', success: false });
    gs.moveHistory.push({ type: 'ask', askerId: targetId, targetId: '0', cardId: '2_s', success: false });
  }
  const move = decideHardMove(gs, '0');
  expect(move.action).toBe('declare');
  expect(validateDeclaration(gs, '0', move.halfSuitId, move.assignment).valid).toBe(true);
});

test('opponents’ private cards can be exchanged without changing the move', () => {
  const gs = _state({ 0: ['1_h','13_d'], 1: ['2_h'], 3: ['9_d'] });
  const random = jest.spyOn(Math,'random').mockReturnValue(0.37);
  try {
    const before = decideHardMove(gs, '0');
    gs.hands.get('1').delete('2_h');
    gs.hands.get('3').delete('9_d');
    gs.hands.get('1').add('9_d');
    gs.hands.get('3').add('2_h');
    expect(decideHardMove(gs, '0')).toEqual(before);
  } finally { random.mockRestore(); }
});

test('respects a partial ask, even when the card is known to belong to a teammate', () => {
  const gs = _state({ 0: ['2_h','1_s'], 2: ['4_h'] });
  _know(gs, '2', ['4_h']);
  const move = decideHardMove(gs, '0', { halfSuitId: 'low_h', cardId: '4_h' });
  expect(move).toMatchObject({ action: 'ask', cardId: '4_h' });
  expect(validateAsk(gs, '0', move.targetId, move.cardId).valid).toBe(true);
  expect(decideHardMove(gs, '0', { halfSuitId: 'high_d' })).toBeNull();
});
