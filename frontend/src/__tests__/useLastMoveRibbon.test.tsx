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

it('shows each bot rank only when attempted and keeps earlier hits when the last rank misses', () => {
  const first = { ...ask, batchCardIds: undefined, animation: { checkMs: 1000, replyMs: 400, motionMs: 2000 } };
  const { result, rerender } = renderHook((props: Props) => useLastMoveRibbon({ ...props, players: [] }), {
    initialProps: { lastAsk: first, reply: first } as Props,
  });
  expect(result.current).toMatchObject({ requestedCardIds: ['1_h'], inProgress: false });

  const animation = { checkMs: 0, replyMs: 400, motionMs: 2000 };
  const second = { ...ask, cardId: '2_h', batchCardIds: ['1_h', '2_h'], animation };
  rerender({ lastAsk: second, reply: second });
  expect(result.current).toMatchObject({ requestedCardIds: ['1_h', '2_h'], successfulCardIds: ['1_h', '2_h'], inProgress: false });

  const last = { ...ask, cardId: '3_h', success: false, newTurnPlayerId: 'b', animation };
  rerender({ lastAsk: last, reply: last });
  expect(result.current).toMatchObject({ requestedCardIds: ['1_h', '2_h', '3_h'], successfulCardIds: ['1_h', '2_h'], deniedCardIds: ['3_h'] });
});

it('keeps earlier hits when the bot reveals more than one card on a continuation', () => {
  const first = { ...ask, batchCardIds: undefined };
  const { result, rerender } = renderHook((props: Props) => useLastMoveRibbon({ ...props, players: [] }), {
    initialProps: { lastAsk: first, reply: first } as Props,
  });
  const animation = { checkMs: 0, replyMs: 400, motionMs: 2000 };
  const second = { ...ask, cardId: '2_h', animation };
  rerender({ lastAsk: second, reply: second });
  expect(result.current).toMatchObject({
    requestedCardIds: ['1_h', '2_h', '3_h'], successfulCardIds: ['1_h', '2_h'], inProgress: true,
  });
  const third = { ...second, cardId: '3_h' };
  rerender({ lastAsk: third, reply: third });
  expect(result.current).toMatchObject({ successfulCardIds: ['1_h', '2_h', '3_h'], inProgress: false });

  const guess = { ...third, cardId: '4_h', batchCardIds: ['1_h', '2_h', '3_h', '4_h'], success: false, newTurnPlayerId: 'b' };
  rerender({ lastAsk: guess, reply: guess });
  expect(result.current).toMatchObject({
    requestedCardIds: guess.batchCardIds, successfulCardIds: ['1_h', '2_h', '3_h'], deniedCardIds: ['4_h'], inProgress: false,
  });
});

it('starts a separate summary for a fresh human selection against the same opponent', () => {
  const first = { ...ask, batchCardIds: undefined };
  const { result, rerender } = renderHook((props: Props) => useLastMoveRibbon({ ...props, players: [] }), {
    initialProps: { lastAsk: first, reply: first } as Props,
  });
  const humanAsk = { ...ask, cardId: '2_h', batchCardIds: ['2_h', '3_h'] };
  rerender({ lastAsk: humanAsk, reply: humanAsk });
  expect(result.current).toMatchObject({ requestedCardIds: ['2_h', '3_h'], successfulCardIds: ['2_h'], inProgress: true });
  const last = { ...humanAsk, cardId: '3_h' };
  rerender({ lastAsk: last, reply: last });
  expect(result.current).toMatchObject({ requestedCardIds: ['2_h', '3_h'], successfulCardIds: ['2_h', '3_h'], inProgress: false });
});

it('renders a live timeout declaration even without a legacy string', () => {
  const declaration: DeclarationResultPayload = { type: 'declaration_result', declarerId: 'a', halfSuitId: 'low_h',
    correct: false, timedOut: true, winningTeam: 2, newTurnPlayerId: 'b', assignment: {}, lastMove: '' };
  const { result } = renderHook(() => useLastMoveRibbon({ lastAsk: null, reply: null, declaration, players: [] }));
  expect(result.current).toEqual({ type: 'declaration', declarerId: 'a', halfSuitId: 'low_h', correct: false, timedOut: true, winningTeam: 2 });
});
