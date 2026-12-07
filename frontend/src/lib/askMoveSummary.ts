import type { AskMoveSummary, AskResultPayload, CardId } from '@/types/game';

export interface AskMoveBatch {
  askerId: string;
  targetId: string;
  requestedCardIds: CardId[];
  hasExplicitBatch: boolean;
  successfulCardIds: CardId[];
  deniedCardIds: CardId[];
}

function _arraysEqual(left: CardId[], right: CardId[]): boolean {
  return left.length === right.length && left.every((cardId, index) => cardId === right[index]);
}

function _getRequestedCardIds(result: AskResultPayload): {
  cardIds: CardId[];
  hasExplicitBatch: boolean;
} {
  const batchCardIds = Array.isArray(result.batchCardIds)
    ? result.batchCardIds.filter((cardId): cardId is CardId => typeof cardId === 'string')
    : [];

  if (batchCardIds.length === 0) {
    return { cardIds: [result.cardId], hasExplicitBatch: false };
  }

  const dedupedCardIds: CardId[] = [];
  for (const cardId of batchCardIds) {
    if (!dedupedCardIds.includes(cardId)) dedupedCardIds.push(cardId);
  }
  if (!dedupedCardIds.includes(result.cardId)) {
    dedupedCardIds.unshift(result.cardId);
  }

  return {
    cardIds: dedupedCardIds,
    hasExplicitBatch: dedupedCardIds.length > 1,
  };
}

export function advanceAskMoveBatch(
  currentBatch: AskMoveBatch | null,
  result: AskResultPayload,
): AskMoveBatch {
  const { cardIds: requestedCardIds, hasExplicitBatch } = _getRequestedCardIds(result);
  // A bot can reveal more of its request after the previously shown cards transfer.
  const extendsAttemptedCards = currentBatch && result.animation?.checkMs === 0 &&
    currentBatch.successfulCardIds.length === currentBatch.requestedCardIds.length &&
    requestedCardIds[currentBatch.successfulCardIds.length] === result.cardId &&
    currentBatch.successfulCardIds.every((cardId, index) => requestedCardIds[index] === cardId);
  const canAppend =
    currentBatch &&
    currentBatch.askerId === result.askerId &&
    currentBatch.targetId === result.targetId &&
    currentBatch.deniedCardIds.length === 0 &&
    !currentBatch.successfulCardIds.includes(result.cardId) &&
    ((!currentBatch.hasExplicitBatch && !hasExplicitBatch) ||
      _arraysEqual(currentBatch.requestedCardIds, requestedCardIds) || extendsAttemptedCards);

  const nextBatch: AskMoveBatch = {
    askerId: result.askerId,
    targetId: result.targetId,
    requestedCardIds: canAppend && !hasExplicitBatch ? [...currentBatch.requestedCardIds, result.cardId] : requestedCardIds,
    hasExplicitBatch,
    successfulCardIds: canAppend ? [...currentBatch.successfulCardIds] : [],
    deniedCardIds: [],
  };

  if (result.success) {
    nextBatch.successfulCardIds.push(result.cardId);
  } else {
    nextBatch.deniedCardIds.push(result.cardId);
  }

  return nextBatch;
}

export function buildAskMoveSummary(
  batch: AskMoveBatch,
  lastResult: AskResultPayload,
): AskMoveSummary {
  const attemptedCardIds = [...batch.successfulCardIds, ...batch.deniedCardIds];
  const requestedCardIds = batch.requestedCardIds.length > 0
    ? batch.requestedCardIds
    : attemptedCardIds;
  const inProgress =
    requestedCardIds.length > attemptedCardIds.length &&
    requestedCardIds.at(-1) !== lastResult.cardId &&
    lastResult.success &&
    lastResult.newTurnPlayerId === lastResult.askerId &&
    batch.deniedCardIds.length === 0;

  return {
    type: 'ask_summary',
    askerId: batch.askerId,
    targetId: batch.targetId,
    requestedCardIds: inProgress ? requestedCardIds : attemptedCardIds,
    successfulCardIds: [...batch.successfulCardIds],
    deniedCardIds: [...batch.deniedCardIds],
    pending: false,
    inProgress,
  };
}
