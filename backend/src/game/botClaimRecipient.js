'use strict';

const { getCardCount, getHand, getPlayerTeam } = require('./gameState');
const { getHardPublicCards } = require('./botHard');
const { forEachPossibleDeal } = require('./botEndgameDeals');

function chooseInformedClaimRecipient(gs, declarerId, eligibleIds, existingChoice) {
  if (eligibleIds.length < 2 || gs.declaredSuits.size < 5) return existingChoice;
  const team = getPlayerTeam(gs, declarerId);
  if (gs.players.some(p => p.teamId !== team && getCardCount(gs, p.playerId) > 0)) return existingChoice;

  const cards = getHardPublicCards(gs);
  if (!cards.length || cards.length > 18) return existingChoice;
  const suits = [...new Set(cards.map(card => card.suit))];
  const suitIndices = cards.map(card => suits.indexOf(card.suit));
  const suitMasks = suits.map(() => 0);
  const declarerSeat = gs.players.findIndex(p => p.playerId === declarerId);
  const hand = getHand(gs, declarerId);
  let declarerMask = 0;
  cards.forEach((card, index) => {
    suitMasks[suitIndices[index]] |= 1 << index;
    if (hand.has(card.id)) declarerMask |= 1 << index;
  });

  const candidates = gs.players.flatMap((p, seat) =>
    eligibleIds.includes(p.playerId) ? [{ id: p.playerId, seat, hands: new Map() }] : []);
  const worlds = forEachPossibleDeal(gs, cards, owners => {
    const hands = gs.players.map(() => 0);
    const assignments = suits.map(() => 0);
    owners.forEach((seat, index) => {
      hands[seat] |= 1 << index;
      const suit = suitIndices[index];
      assignments[suit] = assignments[suit] * gs.players.length + seat;
    });
    const possibleForDeclarer = hands[declarerSeat] === declarerMask;
    for (const candidate of candidates) {
      const mask = hands[candidate.seat];
      let observed = candidate.hands.get(mask);
      if (!observed) {
        observed = { assignments: assignments.slice(), weight: 0 };
        candidate.hands.set(mask, observed);
      }
      // The recipient only sees their own hand. The declarer's hand weights their chances of knowing.
      for (let suit = 0; suit < suits.length; suit++) {
        if (observed.assignments[suit] !== assignments[suit]) observed.assignments[suit] = -1;
      }
      if (possibleForDeclarer) observed.weight++;
    }
  });
  if (!worlds) return existingChoice;

  const scores = new Map();
  for (const { id, hands } of candidates) {
    let score = 0;
    for (const [mask, observed] of hands) {
      const knowsClaim = observed.assignments.some((owners, suit) => owners >= 0 && (mask & suitMasks[suit]) !== 0);
      if (knowsClaim) score += observed.weight;
    }
    scores.set(id, score);
  }
  let chosen = existingChoice;
  for (const [id, score] of scores) {
    if (score > (scores.get(chosen) ?? 0)) chosen = id;
  }
  return chosen;
}

module.exports = { chooseInformedClaimRecipient };
