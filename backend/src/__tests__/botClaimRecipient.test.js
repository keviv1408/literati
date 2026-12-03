'use strict';

const { chooseInformedClaimRecipient } = require('../game/botClaimRecipient');
const { buildHalfSuitMap } = require('../game/halfSuits');

function _state(open, hands) {
  const variant = 'remove_8s';
  const players = hands.map((_, seat) => ({ playerId: `p${seat}`, teamId: seat % 2 + 1 }));
  return {
    variant, players,
    hands: new Map(players.map((p, seat) => [p.playerId, new Set(hands[seat])])),
    declaredSuits: new Map([...buildHalfSuitMap(variant).keys()].filter(suit => !open.includes(suit)).map(suit => [suit, {}])),
    botKnowledge: new Map(),
    botHalfSuitPresence: new Map(),
  };
}

test('favors a short hand that can privately distinguish the owners of the last two cards', () => {
  const gs = _state(['high_s'], [['7_s', '9_s', '11_s', '13_s'], [], ['10_s'], [], ['12_s'], []]);
  gs.botKnowledge.set('p0', new Map([['9_s', true], ['11_s', true], ['13_s', true], ['12_s', false]]));
  const recipients = ['p0', 'p2', 'p4'];
  expect(chooseInformedClaimRecipient(gs, 'p0', recipients, 'p0')).toBe('p2');
  expect(chooseInformedClaimRecipient(gs, 'p0', recipients, 'p4')).toBe('p4');
  const first = gs.hands.get('p2');
  gs.hands.set('p2', gs.hands.get('p4'));
  gs.hands.set('p4', first);
  expect(chooseInformedClaimRecipient(gs, 'p0', recipients, 'p0')).toBe('p2');
});

test('considers a certain claim in any remaining suit before passing to the largest hand', () => {
  const gs = _state(['low_s', 'high_d', 'low_c'], [
    ['5_s', '11_d', '3_s', '9_d', '3_c', '6_s', '1_c', '13_d', '10_d', '4_c', '5_c', '2_c'], [],
    ['1_s', '12_d', '2_s', '4_s'], [], ['6_c', '7_d'], [],
  ]);
  gs.botKnowledge.set('p0', new Map(Object.entries({
    '4_s': false, '13_d': true, '7_d': false, '10_d': true,
    '4_c': true, '5_c': true, '2_c': true, '6_c': false,
  })));
  gs.botKnowledge.set('p2', new Map([['4_s', true], ['13_d', false]]));
  gs.botKnowledge.set('p4', new Map([['13_d', false]]));
  gs.botHalfSuitPresence.set('p0', new Map([['low_s', 1], ['high_d', 3], ['low_c', 4]]));
  gs.botHalfSuitPresence.set('p2', new Map([['low_s', 2]]));
  gs.botHalfSuitPresence.set('p4', new Map([['high_d', 1]]));
  expect(chooseInformedClaimRecipient(gs, 'p4', ['p0', 'p2', 'p4'], 'p0')).toBe('p2');
});

test('keeps the existing recipient while opponents can still be asked', () => {
  const gs = _state(['high_s'], [['9_s', '11_s', '13_s'], ['7_s'], ['10_s'], [], ['12_s'], []]);
  expect(chooseInformedClaimRecipient(gs, 'p0', ['p0', 'p2', 'p4'], 'p0')).toBe('p0');
});
