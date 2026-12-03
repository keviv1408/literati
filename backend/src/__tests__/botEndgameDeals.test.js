'use strict';

const { forEachPossibleDeal, chooseForcedDeclaration } = require('../game/botEndgameDeals');

function _state(sizes) {
  const players = sizes.map((_, i) => ({ playerId: String(i), teamId: 1 }));
  const hands = new Map(players.map((p, i) => [p.playerId, new Set(Array.from({ length: sizes[i] }, (_, n) => n))]));
  return { players, hands, botHalfSuitPresence: new Map() };
}

function _card(id, suit, ...holders) {
  return { id, suit, holders };
}

const cards = [
  ...[1, 2, 3, 4, 5].map(n => _card(n + '_s', 'low_s', 0)),
  _card('6_s', 'low_s', 1, 2),
  ...[1, 2, 3].map(n => _card(n + '_h', 'low_h', 2)),
  ...[4, 5, 6].map(n => _card(n + '_h', 'low_h', 1, 2)),
];
const fallback = {
  action: 'declare', halfSuitId: 'low_s',
  assignment: { '1_s': '0', '2_s': '0', '3_s': '0', '4_s': '0', '5_s': '0', '6_s': '1' },
};

test('chooses the spade assignment supported by three of four possible deals', () => {
  const gs = _state([5, 1, 6]);
  const frequencies = [0, 0, 0];
  expect(forEachPossibleDeal(gs, cards, owners => frequencies[owners[5]]++)).toBe(4);
  expect(frequencies).toEqual([0, 1, 3]);
  expect(chooseForcedDeclaration(gs, '0', cards, fallback)).toEqual({
    ...fallback, assignment: { ...fallback.assignment, '6_s': '2' },
  });
});

test('enforces public suit minima without double-counting deals with interchangeable slots', () => {
  const gs = _state([5, 1, 6]);
  gs.botHalfSuitPresence.set('1', new Map([['low_h', 1]]));
  const assignments = [];
  expect(forEachPossibleDeal(gs, cards, owners => assignments.push(owners.slice()))).toBe(3);
  expect(assignments.every(owners => owners[5] === 2)).toBe(true);
});

test('keeps the original assignment when both alternatives have equal support', () => {
  expect(chooseForcedDeclaration(_state([5, 2, 5]), '0', cards, fallback)).toBe(fallback);
});

test('prefers another protected half-suit when its whole assignment has higher support', () => {
  const gs = _state([6, 1, 5]);
  const both = cards.map(card => card.id === '1_h' ? _card('1_h', 'low_h', 0) : card);
  const hearts = {
    action: 'declare', halfSuitId: 'low_h',
    assignment: { '1_h': '0', '2_h': '2', '3_h': '2', '4_h': '2', '5_h': '2', '6_h': '2' },
  };
  expect(chooseForcedDeclaration(gs, '0', both, hearts)).toEqual({
    ...fallback, assignment: { ...fallback.assignment, '6_s': '2' },
  });
});

test('discards partial frequencies if the search cannot cover every deal', () => {
  const gs = _state([5, 6, 13]);
  const broad = cards.concat(
    [1, 2, 3, 4, 5, 6].map(n => _card(n + '_c', 'low_c', 1, 2)),
    [8, 9, 10, 11, 12, 13].map(n => _card(n + '_s', 'high_s', 1, 2))
  );
  expect(forEachPossibleDeal(gs, broad, () => {})).toBeNull();
  expect(chooseForcedDeclaration(gs, '0', broad, fallback)).toBe(fallback);
});
