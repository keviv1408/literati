'use strict';

const { decideBotMove } = require('./botLogic');
const { validateAsk } = require('./gameEngine');
const { cardHalfSuit, getCardCount } = require('./gameState');

function chooseBotAskContinuation(gs, botId, targetId, attemptedCardIds, knownAskCardIds) {
  if (!knownAskCardIds?.length || !attemptedCardIds.length ||
      gs.status !== 'active' || gs.currentTurnPlayerId !== botId || getCardCount(gs, targetId) === 0) return null;

  const halfSuit = cardHalfSuit(gs, attemptedCardIds[0]);
  const nextKnown = knownAskCardIds[attemptedCardIds.length];
  if (nextKnown) {
    if (cardHalfSuit(gs, nextKnown) !== halfSuit || !validateAsk(gs, botId, targetId, nextKnown).valid) return null;
    return { cardId: nextKnown, isGuess: false, botAskNarration: { reason: 'known_holder' } };
  }

  if (attemptedCardIds.length !== knownAskCardIds.length) return null;
  // A guess earns its place only if the bot still prefers it after the known cards transfer.
  const next = decideBotMove(gs, botId);
  if (next.action !== 'ask' || next.targetId !== targetId || next.knownAskCardIds?.length ||
      cardHalfSuit(gs, next.cardId) !== halfSuit || !validateAsk(gs, botId, targetId, next.cardId).valid) return null;
  const reason = next.botAskNarration?.reason;
  if (reason === 'signal_probe' || reason === 'emergency_guess') return null;
  return { cardId: next.cardId, isGuess: true, botAskNarration: reason ? { reason } : undefined };
}

module.exports = { chooseBotAskContinuation };
