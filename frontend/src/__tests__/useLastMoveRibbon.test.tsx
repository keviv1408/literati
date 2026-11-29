import { renderHook } from '@testing-library/react';
import { useLastMoveRibbon } from '@/hooks/useLastMoveRibbon';
import type { AskResultPayload, DeclarationResultPayload, PublicMove } from '@/types/game';
import type { TableAsk } from '@/hooks/useAskResultAnimations';

const ask: AskResultPayload = {
  type: 'ask_result', askerId: 'a', targetId: 'b', cardId: '1_h', success: true,
  newTurnPlayerId: 'a', lastMove: '', batchCardIds: ['1_h', '2_h', '3_h'],
};

interface Props {
  lastAsk: AskResultPayload | null;
  pendingAsk?: AskResultPayload | null;
  reply: AskResultPayload | null;
  question?: TableAsk;
  savedDetails?: PublicMove | null;
  savedMove?: string | null;
  declaration?: DeclarationResultPayload | null;
}

it('keeps the current question separate from the timed reply and handles a mixed batch without English text', () => {
  const onReply = jest.fn();
  const { result, rerender } = renderHook((props: Props) => useLastMoveRibbon({ ...props, players: [], onReply }), {
    initialProps: { lastAsk: null, reply: null, savedMove: 'Previous move' } as Props,
  });
  rerender({ lastAsk: ask, pendingAsk: ask, reply: null });
  expect(result.current).toBe('Previous move');
  rerender({ lastAsk: ask, pendingAsk: ask, reply: null, question: { askerId: 'a', targetId: 'b', cards: ['1_h', '2_h', '3_h'], denied: null } });
  expect(result.current).toMatchObject({ type: 'ask_summary', pending: true });
  expect(onReply).not.toHaveBeenCalled();
  rerender({ lastAsk: ask, pendingAsk: ask, reply: ask });
  expect(result.current).toMatchObject({ inProgress: true, successfulCardIds: ['1_h'] });
  expect(onReply).toHaveBeenCalledTimes(1);
  const denied = { ...ask, cardId: '2_h', success: false, newTurnPlayerId: 'b' };
  rerender({ lastAsk: denied, pendingAsk: denied, reply: denied });
  expect(result.current).toMatchObject({ requestedCardIds: ['1_h', '2_h'], successfulCardIds: ['1_h'], deniedCardIds: ['2_h'], inProgress: false });
});

it('resets batch and reply identity on reconnect, restores facts, and does not replay sound', () => {
  const onReply = jest.fn();
  const restored: PublicMove = { type: 'ask', askerId: 'b', targetId: 'a', cardId: '13_c', success: false };
  const { result, rerender } = renderHook((props: Props) => useLastMoveRibbon({ ...props, players: [], onReply }), {
    initialProps: { lastAsk: ask, reply: ask } as Props,
  });
  expect(onReply).toHaveBeenCalledTimes(1);
  rerender({ lastAsk: null, reply: null, savedDetails: restored, savedMove: 'Wrong old text' });
  expect(result.current).toEqual(restored);
  expect(onReply).toHaveBeenCalledTimes(1);
  rerender({ lastAsk: ask, reply: ask });
  expect(result.current).toMatchObject({ successfulCardIds: ['1_h'] });
  expect(onReply).toHaveBeenCalledTimes(2);
  rerender({ lastAsk: null, reply: null, savedMove: 'Legacy snapshot', savedDetails: null });
  expect(result.current).toBe('Legacy snapshot');
});

it('renders a live timeout declaration even without a legacy string', () => {
  const declaration: DeclarationResultPayload = { type: 'declaration_result', declarerId: 'a', halfSuitId: 'low_h',
    correct: false, timedOut: true, winningTeam: 2, newTurnPlayerId: 'b', assignment: {}, lastMove: '' };
  const { result } = renderHook(() => useLastMoveRibbon({ lastAsk: null, reply: null, declaration, players: [] }));
  expect(result.current).toEqual({ type: 'declaration', declarerId: 'a', halfSuitId: 'low_h', correct: false, timedOut: true, winningTeam: 2 });
});
