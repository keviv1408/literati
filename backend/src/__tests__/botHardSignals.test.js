'use strict';

const { scorePartnerSignals } = require('../game/botHardSignals');
const { decideHardMove } = require('../game/botHard');
const { buildHalfSuitMap } = require('../game/halfSuits');
const { updateKnowledgeAfterAsk } = require('../game/botLogic');

const suits = buildHalfSuitMap('remove_7s');
const players = Array.from({ length: 6 }, (_, seat) => ({
  playerId: String(seat), teamId: seat % 2 + 1, isBot: seat !== 2,
}));
const bot = players[0];

function _round() {
  return {
    players, status: 'active', currentTurnPlayerId: bot.playerId, variant: 'remove_7s',
    hands: new Map(players.map((player, seat) => [player.playerId, new Set([`${seat + 1}_h`, `${seat + 1}_c`])])),
    declaredSuits: new Map([...suits.keys()].filter(s => s !== 'low_h' && s !== 'low_c').map(s => [s, {}])),
    botKnowledge: new Map(), botHalfSuitPresence: new Map(), moveHistory: [],
  };
}

function _ask(gs, askerId, targetId, cardId, success = false) {
  gs.moveHistory.push({ type: 'ask', askerId, targetId, cardId, success });
  updateKnowledgeAfterAsk(gs, askerId, targetId, cardId, success);
  if (success) {
    gs.hands.get(targetId).delete(cardId);
    gs.hands.get(askerId).add(cardId);
  }
}

function _scores(gs) {
  const cards = [...suits].filter(([suit]) => !gs.declaredSuits.has(suit)).flatMap(([suit, ids]) =>
    ids.map(id => ({
      id, suit,
      knownSeat: players.findIndex(p => gs.botKnowledge.get(p.playerId)?.get(id) === true),
      holders: players.flatMap((p, seat) => gs.botKnowledge.get(p.playerId)?.get(id) === false ? [] : [seat]),
    })));
  return scorePartnerSignals(gs, bot, gs.hands.get(bot.playerId), cards);
}

test('answers a partner’s miss by continuing the rank or switching ranks when holding it', () => {
  const gs = _round();
  _ask(gs, '2', '1', '4_h');
  expect(_scores(gs).get('4_h')).toBeGreaterThan(0);
  expect(_scores(gs).has('5_h')).toBe(false);
  expect(decideHardMove(gs, '0')).toMatchObject({ action: 'ask', cardId: '4_h' });

  const held = _round();
  _ask(held, '2', '1', '1_h');
  expect(_scores(held).get('5_h')).toBeGreaterThan(0);
  expect(_scores(held).has('5_c')).toBe(false);
  expect(decideHardMove(held, '0').cardId).toMatch(/_h$/);

  held.hands.get('0').delete('1_h');
  expect(_scores(held).size).toBe(0);
});

test('a partner switching ranks is weak evidence, even when the partner is human', () => {
  const gs = _round();
  _ask(gs, '0', '3', '3_h');
  _ask(gs, '3', '2', '3_c', true);
  _ask(gs, '2', '1', '5_h');
  expect(_scores(gs).get('3_h')).toBeLessThan(0);
  expect(gs.botKnowledge.get('2').get('3_h')).toBeUndefined();
  expect(decideHardMove(gs, '0').action).toBe('ask');

  _ask(gs, '5', '2', '3_h', true);
  expect(_scores(gs).has('3_h')).toBe(false);
});

test('a switched rank never proves a claim when two teammate assignments still fit', () => {
  const gs = _round();
  const hands = [['1_h', '2_h', '3_h'], ['1_c', '2_c'], ['4_h'], ['3_c', '4_c'], ['5_h', '6_h'], ['5_c', '6_c']];
  for (const [seat, cards] of hands.entries()) {
    const id = String(seat);
    gs.hands.set(id, new Set(cards));
    if (seat % 2 === 1) gs.botKnowledge.set(id, new Map(cards.map(card => [card, true])));
  }
  _ask(gs, '0', '1', '4_h');
  _ask(gs, '2', '3', '5_h');
  expect(decideHardMove(gs, '0').action).toBe('ask');
  gs.hands.set('2', new Set(['6_h']));
  gs.hands.set('4', new Set(['4_h', '5_h']));
  expect(decideHardMove(gs, '0').action).toBe('ask');
});

test('claims, an intervening partner turn, and stale misses end the request for a signal', () => {
  const gs = _round();
  _ask(gs, '2', '1', '4_h');
  _ask(gs, '0', '3', '6_c');
  expect(_scores(gs).has('4_h')).toBe(false);
  _ask(gs, '2', '1', '4_h');
  for (let i = 0; i < 2 * players.length; i++) _ask(gs, '3', '4', '6_c');
  expect(_scores(gs).has('4_h')).toBe(false);
  _ask(gs, '2', '1', '4_h');
  gs.declaredSuits.set('low_h', {});
  expect(_scores(gs).size).toBe(0);
});

test('sends a response only to a teammate’s unresolved miss', () => {
  const gs = _round();
  _ask(gs, '1', '4', '6_h');
  expect(_scores(gs).size).toBe(0);
  _ask(gs, '0', '3', '2_h');
  expect(_scores(gs).size).toBe(0);
  _ask(gs, '2', '1', '2_h', true);
  expect(_scores(gs).size).toBe(0);
});

test('a signal cannot displace a guaranteed opponent card', () => {
  const gs = _round();
  _ask(gs, '1', '0', '1_c', true);
  _ask(gs, '2', '1', '4_h');
  gs.hands.get('0').add('5_c');
  gs.hands.get('4').delete('5_c');
  expect(decideHardMove(gs, '0')).toMatchObject({ action: 'ask', targetId: '1', cardId: '1_c',
    knownAskCardIds: ['1_c'] });
});
