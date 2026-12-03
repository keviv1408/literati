import { expect, test } from '@playwright/test';
import { findFrame, type Msg } from '../tests/helpers/gameWire';
import { STANDIN_URL } from './lib/limits';
import { legalMisses } from './lib/policy';
import { closeTable, liveSocket, openTable, type Table } from './lib/seats';
import { startStack } from './lib/stack';

async function _savedMoves(room: string): Promise<Msg[]> {
  const url = new URL('/rest/v1/rooms', STANDIN_URL);
  url.searchParams.set('code', 'eq.' + room);
  url.searchParams.set('select', 'game_state,game_updates(sequence,event)');
  const response = await fetch(url);
  expect(response.ok).toBe(true);
  const [row] = await response.json();
  return [...row.game_state.moveHistory, ...row.game_updates.flatMap((update: { event: { moves?: Msg[] } }) => update.event.moves ?? [])];
}

function _ask(table: Table, askerId: string) {
  const { targetPlayerId, cardId } = legalMisses(table.model, askerId)[0];
  const seat = table.seats.find(player => player.playerId === askerId)!;
  liveSocket(seat)!.server!.send(JSON.stringify({ type: 'ask_card', targetPlayerId, cardId }));
  return { askerId, targetId: targetPlayerId, cardId, success: false };
}

test('six seats recover a committed ask after the database stalls before acknowledging it', async ({ browser }) => {
  const stack = await startStack('standin', test.info().outputDir);
  let table: Table | undefined;
  try {
    table = await openTable(browser, stack);
    const { roomCode, seats } = table;
    const before = seats.map(seat => liveSocket(seat)!);
    const control = STANDIN_URL + '/__standin/stall';
    const armed = await fetch(control, { method: 'POST', body: JSON.stringify({ roomCode }) });
    expect(armed.status).toBe(204);
    const first = _ask(table, table.model.turn);
    await expect.poll(async () => {
      const state = await (await fetch(control)).json();
      return state.committed && state.blockedReads > 0;
    }, { timeout: 30_000 }).toBe(true);
    for (const socket of before) {
      expect(findFrame(socket, 'ask_result')).toBeUndefined();
      expect(findFrame(socket, 'error', msg => msg.code === 'SAVE_FAILED')).toBeDefined();
    }

    expect((await fetch(control, { method: 'DELETE' })).status).toBe(204);
    await expect.poll(() => seats.every((seat, i) => {
      const current = liveSocket(seat);
      return current && current !== before[i];
    }), { timeout: 45_000 }).toBe(true);
    for (const seat of seats) {
      const init = findFrame(liveSocket(seat)!, 'game_init')!.msg;
      expect(init.myPlayerId).toBe(seat.playerId);
      expect(init.gameState.currentTurnPlayerId).toBe(first.targetId);
      expect(init.askHistory).toEqual([expect.objectContaining(first)]);
    }
    expect(await _savedMoves(roomCode)).toEqual([expect.objectContaining(first)]);

    const second = _ask(table, first.targetId);
    await expect.poll(() => seats.map(seat => findFrame(liveSocket(seat)!, 'ask_result')?.msg))
      .toEqual(seats.map(() => expect.objectContaining({ ...second, newTurnPlayerId: second.targetId })));
    expect(await _savedMoves(roomCode)).toEqual([expect.objectContaining(first), expect.objectContaining(second)]);
  } finally {
    try {
      if (table) await closeTable(table);
    } finally {
      await stack.stop();
    }
  }
});
