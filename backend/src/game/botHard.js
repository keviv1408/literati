'use strict';

const { buildHalfSuitMap, TIEBREAKER_HALF_SUIT } = require('./halfSuits');
const { getHand, getCardCount } = require('./gameState');
const { chooseForcedDeclaration } = require('./botEndgameDeals');
const { scorePartnerSignals } = require('./botHardSignals');

function _minimum(gs, playerId, suit) {
  const evidence = gs.botHalfSuitPresence?.get(playerId);
  return evidence instanceof Map ? evidence.get(suit) ?? 0 : Number(evidence?.has(suit) ?? false);
}

function _publicCards(gs, botId, hand, suits) {
  const cards = [];
  for (const [suit, ids] of suits) {
    if (gs.declaredSuits.has(suit)) continue;
    for (const id of ids) {
      const knownSeat = gs.players.findIndex(p => gs.botKnowledge?.get(p.playerId)?.get(id) === true);
      const holders = [];
      for (const [seat, player] of gs.players.entries()) {
        const possible = player.playerId === botId ? hand.has(id)
          : !hand.has(id) && getCardCount(gs, player.playerId) > 0 &&
            gs.botKnowledge?.get(player.playerId)?.get(id) !== false;
        if (possible && (knownSeat === -1 || knownSeat === seat)) holders.push(seat);
      }
      cards.push({ id, suit, holders, knownSeat, chances: new Map(), witness: holders[0] });
    }
  }
  return cards;
}

function _handSlots(gs, suits) {
  const slots = [];
  for (const [seat, player] of gs.players.entries()) {
    let free = getCardCount(gs, player.playerId);
    for (const suit of suits.keys()) {
      if (gs.declaredSuits.has(suit)) continue;
      const count = _minimum(gs, player.playerId, suit);
      for (let i = 0; i < count; i++) slots.push({ seat, suit });
      free -= count;
    }
    if (free < 0) return [];
    for (let i = 0; i < free; i++) slots.push({ seat, suit: null });
  }
  return slots;
}

function _matchCards(edges) {
  const occupants = Array(edges.length).fill(-1);
  function place(card, visited) {
    for (const slot of edges[card]) {
      if (visited.has(slot)) continue;
      visited.add(slot);
      if (occupants[slot] === -1 || place(occupants[slot], visited)) {
        occupants[slot] = card;
        return true;
      }
    }
    return false;
  }
  return edges.every((_, card) => place(card, new Set())) ? occupants : null;
}

function _fitHands(cards, slots) {
  if (slots.length !== cards.length) return;
  const edges = cards.map(card => slots.flatMap(({ seat, suit }, slot) =>
    card.holders.includes(seat) && (!suit || suit === card.suit) ? [slot] : []));
  const occupants = _matchCards(edges);
  if (!occupants) return;

  // An alternative slot is feasible exactly when cards can swap along a closed cycle.
  const reachable = edges.map((_, start) => {
    const seen = new Set([start]);
    for (const card of seen) {
      for (const slot of edges[card]) seen.add(occupants[slot]);
    }
    return seen;
  });
  const possible = edges.map((row, card) => row.filter(slot => reachable[occupants[slot]].has(card)));
  occupants.forEach((card, slot) => { cards[card].witness = slots[slot].seat; });

  // Balancing the remaining slots estimates ambiguous asks while preserving all proven holders.
  const slotWeights = slots.map(() => 1);
  const rowTotals = cards.map(() => 0);
  for (let iteration = 0; iteration < 8; iteration++) {
    const assigned = slots.map(() => 0);
    possible.forEach((row, card) => {
      rowTotals[card] = row.reduce((total, slot) => total + slotWeights[slot], 0);
      for (const slot of row) assigned[slot] += slotWeights[slot] / rowTotals[card];
    });
    if (iteration < 7) slotWeights.forEach((w, i) => { slotWeights[i] = w / assigned[i]; });
  }
  cards.forEach((card, i) => {
    for (const slot of possible[i]) {
      const seat = slots[slot].seat;
      card.chances.set(seat, (card.chances.get(seat) ?? 0) + slotWeights[slot] / rowTotals[i]);
    }
    card.holders = [...card.chances.keys()];
  });
}

function getHardPublicCards(gs) {
  const suits = buildHalfSuitMap(gs.variant);
  const cards = _publicCards(gs, null, new Set(), suits);
  _fitHands(cards, _handSlots(gs, suits));
  return cards;
}

function _recentPairLength(gs, botId, opponentId) {
  let length = 0;
  const history = gs.moveHistory ?? [];
  for (let i = history.length - 1; i >= 0; i--) {
    const move = history[i];
    if (move.type !== 'ask') break;
    if (!(move.askerId === botId && move.targetId === opponentId) &&
        !(move.askerId === opponentId && move.targetId === botId)) break;
    length++;
  }
  return length;
}

function _disclosureOnMiss(gs, botId, hand, group) {
  const known = gs.botKnowledge?.get(botId);
  const unlocated = group.filter(card => card.knownSeat < 0 && known?.get(card.id) !== false);
  const concealed = unlocated.filter(card => hand.has(card.id)).length;
  const newSuit = concealed > 0 && !_minimum(gs, botId, group[0].suit) &&
    !group.some(card => hand.has(card.id) && card.knownSeat >= 0);
  // Ruling out one of the last possible ranks discloses more of our hand.
  const rankCost = concealed < unlocated.length ? Math.log2(unlocated.length / (unlocated.length - concealed)) : 0;
  return group.map(card => (newSuit ? 0.5 : 0) +
    (card.knownSeat < 0 && known?.get(card.id) !== false ? rankCost : 0));
}

function _signalProtectedSuit(gs, botId, hand, group, ownSuits, opponents, threats, repeats) {
  const knowledge = gs.botKnowledge?.get(botId);
  const missing = group.filter(card => !hand.has(card.id));
  const newSignal = missing.find(card => knowledge?.get(card.id) !== false && card.knownSeat < 0);
  const window = 2 * gs.players.length;
  const history = (gs.moveHistory ?? []).slice(-window);
  const cost = seat => threats[seat] + 0.2 * repeats[seat];
  if (!newSignal && history.length === window && history.every(move => move.type === 'ask' && !move.success)) {
    const moves = gs.moveHistory;
    const lastChange = moves.findLastIndex(move => move.type !== 'ask' || move.success);
    const misses = moves.slice(lastChange + 1);
    const tried = new Set(misses.filter(move => move.askerId === botId).map(move => move.targetId));
    const signals = ownSuits.flatMap(({ group: suitCards }) => suitCards.filter(card => !hand.has(card.id)));
    const byTimeSinceTurn = [...opponents].sort((a, b) => {
      const lastTurn = seat => misses.findLastIndex(move => move.askerId === gs.players[seat].playerId);
      return lastTurn(a) - lastTurn(b) || cost(a) - cost(b);
    });
    // Several seats can sit out a long run of misses while holding the information needed to claim.
    for (const seat of byTimeSinceTurn) {
      const targetId = gs.players[seat].playerId;
      const targetKnowledge = gs.botKnowledge?.get(targetId);
      const informative = signals.find(card => card.knownSeat < 0 &&
        (knowledge?.get(card.id) !== false || targetKnowledge?.get(card.id) !== false));
      if (informative || !tried.has(targetId)) {
        return { action: 'ask', cardId: (informative ?? missing[0]).id, targetId,
          botAskNarration: { reason: 'signal_probe' } };
      }
    }
    return null;
  }
  const target = opponents.reduce((safe, candidate) => cost(candidate) < cost(safe) ? candidate : safe);
  return {
    action: 'ask', cardId: (newSignal ?? missing[0]).id, targetId: gs.players[target].playerId,
    botAskNarration: { reason: 'signal_probe' },
  };
}

function decideHardMove(gs, botId, partialAsk = null) {
  const hand = getHand(gs, botId);
  if (gs.status !== 'active' || gs.currentTurnPlayerId !== botId || !hand.size) {
    return partialAsk ? null : { action: 'pass' };
  }
  const suits = buildHalfSuitMap(gs.variant);
  const players = gs.players;
  const bot = players.find(p => p.playerId === botId);
  const cards = _publicCards(gs, botId, hand, suits);
  _fitHands(cards, _handSlots(gs, suits));
  const opponents = players.map((p, seat) => seat)
    .filter(seat => players[seat].teamId !== bot.teamId && getCardCount(gs, players[seat].playerId));
  const threats = players.map(() => 0);
  const ownSuits = [];
  let guess = null;
  let guessScore = -Infinity;
  for (const suit of suits.keys()) {
    const group = cards.filter(card => card.suit === suit);
    if (!group.length) continue;
    const ownCount = group.filter(card => hand.has(card.id)).length;
    const teamCount = group.filter(card => card.holders.length &&
      card.holders.every(seat => players[seat].teamId === bot.teamId)).length;
    const exposed = group.filter(card => card.knownSeat >= 0 && players[card.knownSeat].teamId === bot.teamId).length;
    for (const seat of opponents) {
      const exact = group.filter(card => card.holders.length === 1 && card.holders[0] === seat).length;
      const count = Math.max(exact, _minimum(gs, players[seat].playerId, suit));
      if (count > 0) threats[seat] = Math.max(threats[seat], 3 * Math.max(count - 2, 0) + exposed);
    }
    if (!ownCount || (partialAsk && partialAsk.halfSuitId !== suit)) continue;
    ownSuits.push({ group, teamCount, ownCount });
    if (partialAsk || teamCount !== group.length) continue;
    const assignment = Object.fromEntries(group.map(card => [card.id, players[card.witness].playerId]));
    const move = { action: 'declare', halfSuitId: suit, assignment };
    if (group.every(card => card.holders.length === 1)) return move;
    const score = group.reduce((sum, card) => sum + Math.log(card.chances.get(card.witness) ?? 1 / card.holders.length), 0);
    if (score > guessScore) {
      guessScore = score;
      guess = move;
    }
  }

  const repeats = players.map(p => _recentPairLength(gs, botId, p.playerId));
  const signalScores = scorePartnerSignals(gs, bot, hand, cards);
  let best = null;
  let bestScore = -Infinity;
  let tied = 0;
  for (const { group, teamCount, ownCount } of ownSuits) {
    const disclosure = _disclosureOnMiss(gs, botId, hand, group);
    for (const [index, card] of group.entries()) {
      if (hand.has(card.id) || (partialAsk?.cardId && partialAsk.cardId !== card.id)) continue;
      for (const seat of opponents) {
        const possible = card.holders.includes(seat);
        if (!possible && !partialAsk) continue;
        const certain = possible && card.holders.length === 1;
        const chance = possible ? (certain ? 1 : card.chances.get(seat) ?? 1 / card.holders.length) : 0;
        const value = 2 + 0.22 * teamCount + 0.12 * ownCount + Number(teamCount === 5) +
          0.1 * Number(card.suit === TIEBREAKER_HALF_SUIT);
        // Without evidence the opponent can ask back in this suit, privacy only breaks near ties.
        const disclosureWeight = _minimum(gs, players[seat].playerId, card.suit) > 0 ? 0.16 : 1e-6;
        const cost = 1 + threats[seat] + 0.20 * Math.min(5, repeats[seat]) + disclosureWeight * disclosure[index];
        const signal = possible && !certain && !partialAsk
          ? 0.25 * (signalScores.get(card.id) ?? 0) / (1 + threats[seat]) : 0;
        const score = Number(certain) * 20 - Number(!possible) * 20 + chance * value - (1 - chance) * cost + signal;
        if (score < bestScore - 1e-9) continue;
        if (score > bestScore + 1e-9) tied = 0;
        tied++;
        if (Math.random() * tied >= 1) continue;
        bestScore = score;
        best = { action: 'ask', cardId: card.id, targetId: players[seat].playerId,
          botAskNarration: { reason: certain ? 'known_holder' : 'priority_guess' } };
      }
    }
  }
  if (best) {
    const first = cards.find(card => card.id === best.cardId);
    if (partialAsk || first.holders.length !== 1) return best;
    const rest = cards.filter(card => card.suit === first.suit && card !== first &&
      card.holders.length === 1 && card.holders[0] === first.holders[0]);
    return { ...best, knownAskCardIds: [best.cardId, ...rest.map(card => card.id)] };
  }
  if (!guess) return partialAsk ? null : { action: 'pass' };
  if (opponents.length) {
    const group = cards.filter(card => card.suit === guess.halfSuitId);
    const signal = _signalProtectedSuit(gs, botId, hand, group, ownSuits, opponents, threats, repeats);
    if (signal) return signal;
  }
  return chooseForcedDeclaration(gs, botId, cards, guess);
}

module.exports = { decideHardMove, getHardPublicCards };
