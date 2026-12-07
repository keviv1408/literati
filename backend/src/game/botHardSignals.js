'use strict';

function scorePartnerSignals(gs, bot, hand, cards) {
  const scores = new Map();
  const byId = new Map(cards.map(card => [card.id, card]));
  const teamSeats = new Map(gs.players.flatMap((player, seat) =>
    player.teamId === bot.teamId ? [[player.playerId, seat]] : []));
  let lastMiss = null;

  for (const move of (gs.moveHistory ?? []).slice(-2 * gs.players.length)) {
    if (move.type !== 'ask') {
      if (teamSeats.has(move.declarerId)) lastMiss = null;
      continue;
    }
    const card = byId.get(move.cardId);
    if (move.success) {
      scores.delete(move.cardId);
      if (move.cardId === lastMiss?.card.id) lastMiss = null;
    }
    if (!teamSeats.has(move.askerId)) continue;

    // A different rank on a partner's next turn can signal ownership of the missed rank.
    if (lastMiss && card?.suit === lastMiss.card.suit && card.id !== lastMiss.card.id &&
        move.askerId !== lastMiss.askerId && move.askerId !== bot.playerId &&
        lastMiss.card.holders.includes(teamSeats.get(move.askerId))) {
      scores.set(lastMiss.card.id, -0.5);
    }
    lastMiss = !move.success && card?.knownSeat < 0 ? { card, askerId: move.askerId } : null;
  }

  if (lastMiss && lastMiss.askerId !== bot.playerId &&
      cards.some(card => card.suit === lastMiss.card.suit && hand.has(card.id))) {
    const focus = lastMiss.card;
    if (hand.has(focus.id)) {
      for (const card of cards) {
        if (card.suit === focus.suit && !hand.has(card.id)) scores.set(card.id, (scores.get(card.id) ?? 0) + 0.65);
      }
    } else {
      scores.set(focus.id, (scores.get(focus.id) ?? 0) + 0.65);
    }
  }
  return scores;
}

module.exports = { scorePartnerSignals };
