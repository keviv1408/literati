'use strict';

const { getCardCount } = require('./gameState');

const MAX_SEARCH_NODES = 50000;
const MAX_DEALS = 4096;

// The callback borrows the owner array. Its results are usable only if the full search finishes.
function forEachPossibleDeal(gs, cards, visit) {
  const remaining = gs.players.map(p => getCardCount(gs, p.playerId));
  if (remaining.reduce((sum, n) => sum + n, 0) !== cards.length) return null;
  const suits = [...new Set(cards.map(card => card.suit))];
  const minima = gs.players.map(p => {
    const evidence = gs.botHalfSuitPresence?.get(p.playerId);
    return new Map(suits.map(suit => [suit, evidence instanceof Map
      ? evidence.get(suit) ?? 0 : Number(evidence?.has(suit) ?? false)]));
  });
  const required = minima.map(counts => [...counts.values()].reduce((sum, n) => sum + n, 0));
  const owners = Array(cards.length);
  const unknown = [];
  function assign(index, seat) {
    owners[index] = seat;
    remaining[seat]--;
    const suit = cards[index].suit;
    const before = minima[seat].get(suit);
    minima[seat].set(suit, before - 1);
    if (before > 0) required[seat]--;
  }
  function release(index, seat) {
    remaining[seat]++;
    const suit = cards[index].suit;
    const after = minima[seat].get(suit) + 1;
    minima[seat].set(suit, after);
    if (after > 0) required[seat]++;
  }
  for (const [index, card] of cards.entries()) {
    const holders = [...new Set(card.holders)];
    if (!holders.length) return null;
    if (holders.length === 1) assign(index, holders[0]);
    else unknown.push({ index, holders });
  }
  if (remaining.some((n, seat) => n < required[seat])) return null;
  unknown.sort((a, b) => a.holders.length - b.holders.length);

  let nodes = 0;
  let deals = 0;
  function search(depth) {
    if (++nodes > MAX_SEARCH_NODES) return false;
    if (depth === unknown.length) {
      if (deals === MAX_DEALS) return false;
      visit(owners);
      deals++;
      return true;
    }
    const { index, holders } = unknown[depth];
    for (const seat of holders) {
      if (!remaining[seat]) continue;
      assign(index, seat);
      if (remaining[seat] >= required[seat] && !search(depth + 1)) return false;
      release(index, seat);
    }
    return true;
  }
  return search(0) && deals > 0 ? deals : null;
}

function chooseForcedDeclaration(gs, botId, cards, fallback) {
  const seat = gs.players.findIndex(p => p.playerId === botId);
  const team = gs.players[seat].teamId;
  const groups = new Map();
  for (const [i, card] of cards.entries()) {
    if (!groups.has(card.suit)) groups.set(card.suit, []);
    groups.get(card.suit).push(i);
  }
  const options = [];
  for (const [suit, indices] of groups) {
    const held = indices.some(i => cards[i].holders.length === 1 && cards[i].holders[0] === seat);
    const protectedSuit = indices.every(i => cards[i].holders.every(owner => gs.players[owner].teamId === team));
    if (held && protectedSuit) options.push({ suit, indices, counts: new Map() });
  }
  const original = options.find(option => option.suit === fallback.halfSuitId);
  if (!original) return fallback;
  const complete = forEachPossibleDeal(gs, cards, owners => {
    for (const { indices, counts } of options) {
      const key = indices.map(i => owners[i]).join(',');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  });
  if (!complete) return fallback;

  const originalKey = original.indices.map(i => gs.players.findIndex(p =>
    p.playerId === fallback.assignment[cards[i].id])).join(',');
  let highest = original.counts.get(originalKey) ?? 0;
  let best = fallback;
  for (const { suit, indices, counts } of options) {
    for (const [key, frequency] of counts) {
      if (frequency <= highest) continue;
      highest = frequency;
      const seats = key.split(',').map(Number);
      const assignment = Object.fromEntries(indices.map((index, i) =>
        [cards[index].id, gs.players[seats[i]].playerId]));
      best = { action: 'declare', halfSuitId: suit, assignment };
    }
  }
  return best;
}

module.exports = { forEachPossibleDeal, chooseForcedDeclaration };
