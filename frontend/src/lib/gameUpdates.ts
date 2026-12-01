import type { GamePlayer, PublicGameState } from '@/types/game';

type Message = Record<string, unknown>;
interface MoveUpdate {
  state?: Partial<PublicGameState>;
  players?: Partial<GamePlayer>[];
}

export function expandGameMessage(message: Message, spectating: boolean): Message[] {
  if (!message.update || (message.type !== 'ask_result' && message.type !== 'declaration_result')) return [message];
  const { update, moveTs, failure, ...result } = message;
  const { state, players } = update as MoveUpdate;
  const move = result.type === 'ask_result'
    ? { type: 'ask', askerId: result.askerId, targetId: result.targetId, cardId: result.cardId, success: result.success }
    : { type: 'declaration', declarerId: result.declarerId, halfSuitId: result.halfSuitId,
        correct: result.correct, winningTeam: result.winningTeam, timedOut: result.timedOut === true };
  const messages: Message[] = [{
    type: 'game_delta',
    state: { ...state, currentTurnPlayerId: result.newTurnPlayerId, lastMove: result.lastMove, lastMoveDetails: move },
    ...(players && { players }),
  }, result];
  if (spectating && typeof moveTs === 'number') messages.push({
    type: 'spectator_delta', moveHistory: [{ type: move.type, ts: moveTs, message: result.lastMove, move }],
  });
  if (failure) messages.push({
    type: 'declarationFailed', declarerId: result.declarerId, halfSuitId: result.halfSuitId,
    winningTeam: result.winningTeam, assignment: result.assignment, lastMove: result.lastMove, ...failure as Message,
  });
  return messages;
}
