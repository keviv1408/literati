'use strict';

const { randomUUID } = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');
const { checkpointRecoveredGame } = require('../game/gameJournal');
const { startGame, recoverGame } = require('../game/gameSocketServer');
const { getGame, setGame, deleteGame } = require('../game/gameStore');
const { applyAsk, applyForcedFailedDeclaration } = require('../game/gameEngine');
const { updateKnowledgeAfterAsk, updateKnowledgeAfterDeclaration, updateTeamIntentAfterAsk } = require('../game/botLogic');
const { createGameState, buildPersistedSnapshot, restoreGameState, persistGameState, readGameSnapshot } = require('../game/gameState');

function _game() {
  return createGameState({
    roomCode: 'WRITE1', roomId: randomUUID(), generation: randomUUID(), variant: 'remove_7s', playerCount: 6,
    seats: Array.from({ length: 6 }, (_, i) => ({
      seatIndex: i, playerId: String(i), displayName: 'Player ' + i, teamId: i % 2 + 1, isBot: false, isGuest: false,
    })),
  });
}

function _db() {
  return { rpc: jest.fn().mockResolvedValue({ error: null }) };
}

function _writes(db) {
  return db.rpc.mock.calls.map(([, write]) => write);
}

function _room(writes) {
  const last = writes.at(-1);
  const checkpoint = writes.filter(write => write.p_checkpoint).at(-1);
  const updates = writes.filter(write => write.p_sequence > checkpoint.p_sequence);
  return {
    game_generation: last.p_generation, game_sequence: last.p_sequence,
    checkpoint_sequence: checkpoint.p_sequence, game_state: checkpoint.p_checkpoint,
    game_updates: updates.reverse().map(write => ({ sequence: write.p_sequence, event: write.p_event })),
  };
}

function _ask(gs, card) {
  const { success } = applyAsk(gs, '0', '1', card);
  updateKnowledgeAfterAsk(gs, '0', '1', card, success);
  updateTeamIntentAfterAsk(gs, '0', card, success);
}

test('replays asks, inference, hand changes, declarations, turn choice, and individual seat updates', async () => {
  const gs = _game();
  const db = _db();
  await persistGameState(gs, db);
  const firstCard = [...gs.hands.get('1')][0];
  _ask(gs, firstCard);
  await persistGameState(gs, db);
  _ask(gs, firstCard);
  await persistGameState(gs, db);
  applyForcedFailedDeclaration(gs, '0', 'low_s');
  updateKnowledgeAfterDeclaration(gs, 'low_s', {}, false);
  gs.turnRecipients.set('0', '4');
  gs.players[1].botReplacedAt = 100;
  gs.players[1].isBot = true;
  await persistGameState(gs, db);
  gs.turnRecipients.delete('0');
  delete gs.players[1].botReplacedAt;
  await persistGameState(gs, db);

  const writes = _writes(db);
  expect(writes.map(w => w.p_sequence)).toEqual([0, 1, 2, 3, 4]);
  expect(writes.slice(1).every(w => w.p_checkpoint === null)).toBe(true);
  expect(writes.slice(1).map(w => w.p_event.moves?.length)).toEqual([1, 1, 1, undefined]);
  expect(JSON.stringify(writes[1].p_event)).not.toMatch(/moveHistory|guestRecoveryKey|seatIndex/);
  const room = _room(writes);
  const recovered = restoreGameState(readGameSnapshot(room), gs.roomCode, gs.roomId);
  expect(buildPersistedSnapshot(recovered)).toEqual(buildPersistedSnapshot(gs));
  recovered.currentTurnPlayerId = '4';
  await persistGameState(recovered, db);
  expect(_writes(db).at(-1)).toMatchObject({ p_sequence: 5, p_generation: room.game_generation, p_checkpoint: null });
  expect(() => readGameSnapshot({ ...room, game_updates: room.game_updates.slice(1) })).toThrow();
});

test('periodic and final checkpoints include all moves without mutating an earlier checkpoint', async () => {
  const gs = _game();
  const db = _db();
  await persistGameState(gs, db);
  for (let i = 0; i < 34; i++) {
    _ask(gs, '2_h');
    await persistGameState(gs, db);
  }
  gs.status = 'completed';
  gs.winner = 1;
  await persistGameState(gs, db);
  const writes = _writes(db);
  expect(writes.filter(w => w.p_checkpoint).map(w => w.p_sequence)).toEqual([0, 32, 35]);
  expect(writes[0].p_checkpoint.moveHistory).toEqual([]);
  expect(writes[32].p_checkpoint.moveHistory).toHaveLength(32);
  expect(writes.at(-1).p_checkpoint).toEqual(buildPersistedSnapshot(gs));
  expect(writes[33].p_event.moves).toHaveLength(1);
});

test('upgrades a legacy row on its first changed save, using its room ID to fence concurrent writers', async () => {
  const source = _game();
  _ask(source, '9_h');
  const legacy = buildPersistedSnapshot(source);
  delete legacy.botKnowledge;
  delete legacy.botHalfSuitPresence;
  const gs = restoreGameState(readGameSnapshot({ game_state: legacy }), source.roomCode, source.roomId);
  const db = _db();
  gs.botDelayMs = 7000;
  await persistGameState(gs, db);
  expect(_writes(db)[0]).toMatchObject({
    p_sequence: 1, p_generation: source.roomId, p_event: null,
    p_checkpoint: { botDelayMs: 7000, moveHistory: legacy.moveHistory },
  });
});

test.each(['legacy', 'journal'])('reserves the next %s sequence before publishing recovered hands', async format => {
  const gs = _game();
  const db = _db();
  await persistGameState(gs, db);
  const room = _room(_writes(db));
  const snapshot = format === 'legacy' ? room.game_state : readGameSnapshot(room);
  db.rpc.mockResolvedValueOnce({ error: new Error('late write won') });
  await expect(checkpointRecoveredGame(db, gs.roomId, snapshot)).rejects.toThrow('late write won');
  const confirmed = await checkpointRecoveredGame(db, gs.roomId, snapshot);
  const generation = format === 'legacy' ? gs.roomId : room.game_generation;
  expect(confirmed.gameCursor).toEqual({ generation, sequence: 1 });
  expect(_writes(db).at(-1)).toMatchObject({ p_sequence: 1, p_generation: generation, p_checkpoint: room.game_state });
  expect(_writes(db).at(-1).p_checkpoint).not.toHaveProperty('gameCursor');
  const recovered = restoreGameState(confirmed, gs.roomCode, gs.roomId);
  recovered.botDelayMs = 7000;
  await persistGameState(recovered, db);
  expect(_writes(db).at(-1)).toMatchObject({ p_sequence: 2, p_generation: generation, p_checkpoint: null });
});

test('an overlapping save retries a lost response with the same write ID and then appends its own captured change', async () => {
  const gs = _game();
  const db = _db();
  await persistGameState(gs, db);
  let finish;
  db.rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  gs.currentTurnPlayerId = '2';
  const first = persistGameState(gs, db);
  await Promise.resolve();
  gs.currentTurnPlayerId = '4';
  const second = persistGameState(gs, db);
  finish({ error: new Error('response lost') });
  await expect(first).rejects.toThrow('response lost');
  await second;
  const [initial, original, retry, next] = _writes(db);
  expect(retry).toEqual(original);
  expect([initial.p_sequence, original.p_sequence, next.p_sequence]).toEqual([0, 1, 2]);
  expect(original.p_event.changes).toEqual([[['currentTurnPlayerId'], '2']]);
  expect(next.p_event.changes).toEqual([[['currentTurnPlayerId'], '4']]);
  await persistGameState(gs, db);
  expect(_writes(db)).toHaveLength(4);
});

test('aborts a stalled Supabase request and retries the original write ID', async () => {
  jest.useFakeTimers();
  const calls = [];
  let aborted = false;
  const fetch = jest.fn((_url, { signal, body }) => {
    calls.push(JSON.parse(body));
    if (calls.length > 1) return Promise.resolve(new Response(null, { status: 204 }));
    return new Promise((_, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    }, { once: true }));
  });
  try {
    const db = createClient('https://example.invalid', 'test-key', {
      global: { fetch }, auth: { autoRefreshToken: false, persistSession: false },
    });
    const gs = _game();
    const failed = expect(persistGameState(gs, db)).rejects.toThrow('Game save timed out');
    await jest.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(aborted).toBe(true);
    await persistGameState(gs, db);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  } finally {
    jest.useRealTimers();
  }
});

describe('publishing a saved deal', () => {
  const options = {
    roomCode: 'NEW123', roomId: randomUUID(), generation: randomUUID(), variant: 'remove_7s', playerCount: 6,
    seats: Array.from({ length: 6 }, (_, seatIndex) => ({
      seatIndex, playerId: String(seatIndex), displayName: String(seatIndex), teamId: seatIndex % 2 + 1,
    })),
  };
  // Nobody has come to the table yet, and only the live game notes that.
  const live = deal => ({ ...deal, players: deal.players.map(seat => ({ ...seat, neverJoined: true })) });
  afterEach(() => deleteGame(options.roomCode));

  test('keeps the previous round visible until the deal has committed', async () => {
    const previous = { status: 'completed' };
    setGame(options.roomCode, previous);
    let confirm;
    let markSaving;
    const saving = new Promise(resolve => { markSaving = resolve; });
    const db = { rpc: jest.fn(() => new Promise(resolve => { confirm = resolve; markSaving(); })) };
    const starting = startGame(options, db);
    await saving;
    expect(getGame(options.roomCode)).toBe(previous);
    confirm({ error: null });
    expect(await starting).toBe(getGame(options.roomCode));
  });

  test.each([false, true])('a socket cannot replace a pending deal during recovery (readback %p)', async (readback) => {
    let saved;
    let respond;
    let markSaving;
    const saving = new Promise(resolve => { markSaving = resolve; });
    const db = {
      rpc: jest.fn(async (_name, write) => {
        saved = write;
        await new Promise(resolve => { respond = resolve; markSaving(); });
        if (readback) throw new Error('lost write reply');
        return { error: null };
      }),
      from: () => db, select: () => db, eq: () => db, abortSignal: () => db,
      maybeSingle: async () => ({ data: { ..._room([saved]), status: 'in_progress' } }),
    };
    const starting = startGame(options, db);
    await saving;
    const fromDatabase = readGameSnapshot(_room([saved]));
    expect(() => recoverGame(options.roomCode, options.roomId, fromDatabase)).toThrow('still being confirmed');
    expect(getGame(options.roomCode)).toBeUndefined();
    respond();
    if (readback) {
      while (db.rpc.mock.calls.length < 2) await Promise.resolve();
      respond();
    }
    const published = await starting;
    expect(getGame(options.roomCode)).toBe(published);
    expect(buildPersistedSnapshot(published)).toEqual(live(saved.p_checkpoint));
  });

  test('uses the committed deal when both identical writes lose their replies', async () => {
    let committed;
    const db = {
      rpc: jest.fn(async (_name, write) => {
        committed = write;
        throw new Error('lost reply');
      }),
      from: () => db, select: () => db, eq: () => db, abortSignal: () => db,
      maybeSingle: async () => ({ data: { ..._room([committed]), status: 'in_progress' } }),
    };
    const gs = await startGame(options, db);
    expect(db.rpc).toHaveBeenCalledTimes(2);
    expect(db.rpc.mock.calls[0]).toEqual(db.rpc.mock.calls[1]);
    expect(buildPersistedSnapshot(gs)).toEqual(live(committed.p_checkpoint));
    expect(getGame(options.roomCode)).toBe(gs);
  });

  test('a timed-out confirmation retries with a fresh deadline and rejects a different generation', async () => {
    jest.useFakeTimers();
    const controllers = [];
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    try {
      const db = {
        rpc: async () => { throw new Error('lost reply'); },
        from: () => db, select: () => db, eq: () => db,
        abortSignal: signal => ({
          maybeSingle: () => controllers.length === 1
            ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
            : { data: { status: 'in_progress', game_generation: randomUUID() } },
        }),
      };
      const outcome = expect(startGame(options, db)).rejects.toThrow('lost reply');
      await jest.advanceTimersByTimeAsync(0);
      expect(timeout).toHaveBeenCalledWith(10_000);
      controllers[0].abort();
      await jest.advanceTimersByTimeAsync(1000);
      await outcome;
      expect(controllers).toHaveLength(2);
      expect(getGame(options.roomCode)).toBeUndefined();
    } finally {
      timeout.mockRestore();
      jest.useRealTimers();
    }
  });

  test.each([true, false])('holds the claim through a confirmation outage (committed %p)', async committed => {
    jest.useFakeTimers();
    try {
      const previous = { status: 'completed' };
      setGame(options.roomCode, previous);
      let write;
      const db = {
        rpc: jest.fn(async (_name, request) => {
          write = request;
          throw new Error('lost reply');
        }),
        from: () => db, select: () => db, eq: () => db, abortSignal: () => db,
        maybeSingle: jest.fn()
          .mockRejectedValueOnce(new Error('offline'))
          .mockResolvedValueOnce({ error: new Error('still offline') })
          .mockImplementation(() => ({ data: committed
            ? { ..._room([write]), status: 'in_progress' }
            : { status: 'waiting', game_generation: null } })),
      };
      const opening = startGame(options, db);
      const outcome = committed ? opening : expect(opening).rejects.toThrow('lost reply');
      await jest.advanceTimersByTimeAsync(2999);
      expect(db.maybeSingle).toHaveBeenCalledTimes(2);
      expect(getGame(options.roomCode)).toBe(previous);
      await jest.advanceTimersByTimeAsync(1);
      await outcome;
      expect(db.rpc).toHaveBeenCalledTimes(2);
      expect(db.maybeSingle).toHaveBeenCalledTimes(3);
      if (committed) expect(buildPersistedSnapshot(getGame(options.roomCode))).toEqual(live(write.p_checkpoint));
      else expect(getGame(options.roomCode)).toBe(previous);
    } finally {
      jest.useRealTimers();
    }
  });
});
