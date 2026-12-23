const { createClient } = require('@supabase/supabase-js');
const { setImmediate: flush } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { _setSupabaseClient } = require('../db/supabase');
const {
  startGame, recoverGame, handleChooseNextTurn, handleRematchInitiate, handleRematchVote, _openRematchVote,
  cancelTurnTimer, cancelBotTimer, startPostDeclarationTimer, _clearAllSeatHolds,
} = require('../game/gameSocketServer');
const { getGame, registerConnection, _clearAll: clearGames } = require('../game/gameStore');
const { enableCompactUpdates, sendGameInit } = require('../game/gameBroadcast');
const { clearRematch, getVoteSummary } = require('../game/rematchStore');
const { createGameState, serializePlayers, buildPersistedSnapshot, restoreGameState, readGameSnapshot } = require('../game/gameState');
const { viewFor } = require('../safety/views');

it('persists one authoritative taunt snapshot for players and reconnects', () => {
  const customTaunts = {
    given: [{ text: 'You got me!', avatarId: 'avatar-3', audioUrl: 'https://media.example/custom-taunts/ready.wav' }],
    denied: [],
  };
  const seats = Array.from({ length: 6 }, (_, i) => ({
    playerId: `p${i}`, displayName: `Player ${i}`, avatarId: 'avatar-3',
    seatIndex: i, teamId: i % 2 + 1, isGuest: i !== 0, isBot: false,
    ...(i === 0 && { customTaunts }),
  }));
  const game = createGameState({ roomCode: 'TAUNT1', roomId: 'room', variant: 'remove_7s', playerCount: 6, seats });
  expect(serializePlayers(game, viewFor('viewer', game.players))[0].customTaunts).toEqual(customTaunts);
  expect(serializePlayers(game, viewFor('viewer', game.players))[1]).not.toHaveProperty('customTaunts');
  const snapshot = buildPersistedSnapshot(game);
  snapshot.players[0].customTaunts = {
    ...customTaunts,
    denied: [{ text: 'Another avatar', avatarId: 'avatar-4', audioUrl: 'https://media.example/other.wav' }],
  };
  const restored = restoreGameState(snapshot, 'TAUNT1', 'room');
  expect(serializePlayers(restored, viewFor('viewer', restored.players))[0].customTaunts).toEqual(customTaunts);
});

const owner = '11111111-1111-4111-8111-111111111111';
const code = 'TAUNT2';
const roomId = randomUUID();
const generation = randomUUID();

async function _startWithPendingTaunts() {
  const recordings = Array.from({ length: 16 }, (_, i) => ({
    user_id: owner, avatar_id: `avatar-${i + 1}`, outcome: 'given', slot: 0,
    text: `Voice ${i + 1}`, audio_path: `${owner}/${i + 1}.wav`,
  }));
  const reads = [];
  const captures = [];
  const snapshotReads = [];
  const writes = [];
  const fetch = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    switch (pathname.split('/').at(-1)) {
      case 'reward_progress': return Response.json({ owned: ['avatar-16'] });
      case 'user_profiles': return Response.json([{ id: owner, avatar_id: 'avatar-16' }]);
      case 'user_avatar_taunts': return new Promise(resolve => reads.push(resolve));
      case 'rooms': return Response.json({ code });
      case 'capture_game_taunts':
        return new Promise(reply => captures.push({ body: JSON.parse(options.body), reply }));
      case 'game_taunt_snapshots':
        return new Promise((reply, reject) => snapshotReads.push({ query: Object.fromEntries(searchParams), signal: options.signal, reply, reject }));
      case 'save_game_update':
        writes.push(JSON.parse(options.body));
        return Response.json(true);
      case 'approve_game_rematch': return Response.json(true);
      case 'record_room_players': return Response.json(null);
      default: throw new Error(`Unexpected ${options.method} ${url}`);
    }
  };
  const db = createClient('https://taunts-test.invalid', 'test-service-key', {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch },
  });
  const seats = Array.from({ length: 6 }, (_, i) => ({
    playerId: i === 0 ? owner : `bot-${i}`, isGuest: false, isBot: i > 0,
    seatIndex: i, teamId: i % 2 + 1, displayName: `Player ${i}`, avatarId: i === 0 ? 'avatar-13' : null,
  }));
  const messages = [];
  const socket = { readyState: 1, send: json => messages.push(JSON.parse(json)) };
  _setSupabaseClient(db);
  enableCompactUpdates(socket);
  registerConnection(code, owner, socket);
  const game = await startGame({ roomCode: code, roomId, generation, seats, playerCount: 6, variant: 'remove_7s' }, db);
  sendGameInit(game, owner, socket);
  await flush();
  return { db, game, messages, socket, recordings, reads, captures, snapshotReads, writes };
}

function _giveTurnToBot(socket) {
  startPostDeclarationTimer(code, owner, [owner, 'bot-2']);
  return handleChooseNextTurn(code, owner, 'bot-2', socket);
}

function _recoverOpeningCheckpoint(checkpoint, db, socket) {
  const snapshot = readGameSnapshot({
    game_state: checkpoint.p_checkpoint, game_generation: checkpoint.p_generation,
    game_sequence: 0, checkpoint_sequence: 0, game_updates: [],
  });
  clearGames();
  const game = recoverGame(code, roomId, snapshot, undefined, db);
  registerConnection(code, owner, socket);
  sendGameInit(game, owner, socket);
  return game;
}

afterEach(() => {
  cancelTurnTimer(code);
  cancelBotTimer(code);
  _clearAllSeatHolds();
  clearRematch(code);
  clearGames();
  _setSupabaseClient(null);
  jest.useRealTimers();
});

it('commits a turn pass while taunt capture is pending and publishes recordings only after capture succeeds', async () => {
  const { game, messages, socket, recordings, reads, captures, writes } = await _startWithPendingTaunts();
  const player = game.players[0];
  expect(player.avatarId).toMatch(/^avatar-([1-9]|1[0-2])$/);
  expect(writes[0].p_checkpoint.players[0]).not.toHaveProperty('customTaunts');
  expect(messages[0].myHand).toHaveLength(8);
  expect(messages[0].players[0]).not.toHaveProperty('customTaunts');

  reads[0](Response.json(recordings));
  await flush();
  const { body, reply } = captures[0];
  expect(body).toMatchObject({ p_room_id: roomId, p_generation: generation, p_recordings: [{ playerId: owner, avatarId: player.avatarId }] });
  await _giveTurnToBot(socket);
  expect(game.currentTurnPlayerId).toBe('bot-2');
  expect(writes[1]).toMatchObject({ p_sequence: 1, p_event: { changes: [[['currentTurnPlayerId'], 'bot-2']] } });
  expect(messages.some(frame => frame.type === 'post_declaration_turn_selected')).toBe(true);
  sendGameInit(game, owner, socket);
  expect(messages.at(-1).players[0]).not.toHaveProperty('customTaunts');

  reply(Response.json(body.p_recordings));
  await flush();
  expect(player.customTaunts.given.map(line => line.avatarId)).toEqual([player.avatarId]);
  expect(messages.at(-1)).toEqual({ type: 'game_delta', players: [{ playerId: owner, customTaunts: player.customTaunts }] });
  expect(writes).toHaveLength(2);
  sendGameInit(game, owner, socket);
  expect(messages.at(-1).players[0].customTaunts).toEqual(player.customTaunts);
});

it('recovers a published recording before any move has checkpointed it, even if the profile recording changes', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  const { db, game, messages, socket, recordings, reads, captures, snapshotReads, writes } = await _startWithPendingTaunts();
  reads[0](Response.json(recordings));
  await flush();
  const frozen = captures[0].body.p_recordings;
  captures[0].reply(Response.json(frozen));
  await flush();
  expect(messages.at(-1)).toMatchObject({ type: 'game_delta', players: [{ playerId: owner, customTaunts: frozen[0].customTaunts }] });
  expect(writes).toHaveLength(1);
  expect(writes[0].p_checkpoint.players[0]).not.toHaveProperty('customTaunts');

  recordings.forEach(recording => { recording.text = 'Edited after the deal'; });
  const restored = _recoverOpeningCheckpoint(writes[0], db, socket);
  expect(new Set(messages.at(-1).myHand)).toEqual(game.hands.get(owner));
  await flush();
  expect(snapshotReads[0].query).toEqual({ select: 'recordings', room_id: 'eq.' + roomId, generation: 'eq.' + generation });
  snapshotReads[0].reject(new TypeError('Network unavailable'));
  await flush();
  await jest.advanceTimersByTimeAsync(999);
  expect(snapshotReads).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(1);
  snapshotReads[1].reply(Response.json({ message: 'Too many requests' }, { status: 429 }));
  await flush();
  await jest.advanceTimersByTimeAsync(1999);
  expect(snapshotReads).toHaveLength(2);
  await jest.advanceTimersByTimeAsync(1);
  expect(new Set(snapshotReads.map(read => read.signal)).size).toBe(3);
  snapshotReads[2].reply(Response.json([{ recordings: frozen }]));
  await flush();
  expect(reads).toHaveLength(1);
  expect(messages.at(-1)).toMatchObject({ type: 'game_delta', players: [{ playerId: owner, customTaunts: frozen[0].customTaunts }] });
  expect(serializePlayers(restored, viewFor('viewer', restored.players))[0].customTaunts).toEqual(frozen[0].customTaunts);
});

it.each([200, 403, 404])('recovers the hand and saves a turn without retrying a missing or inaccessible snapshot (HTTP %i)', async status => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  const { db, messages, socket, reads, snapshotReads, writes } = await _startWithPendingTaunts();
  reads[0](Response.json([]));
  await flush();
  const game = _recoverOpeningCheckpoint(writes[0], db, socket);
  expect(messages.at(-1).myHand).toHaveLength(8);
  await _giveTurnToBot(socket);
  expect(writes[1].p_event.changes).toEqual([[['currentTurnPlayerId'], 'bot-2']]);
  snapshotReads[0].reply(Response.json(status === 200 ? [] : { message: 'Unavailable' }, { status }));
  await flush();
  await jest.advanceTimersByTimeAsync(3000);
  expect(snapshotReads).toHaveLength(1);
  expect(getGame(code)).toBe(game);
  expect(serializePlayers(game, viewFor('viewer', game.players))[0]).not.toHaveProperty('customTaunts');
  expect(reads).toHaveLength(1);
});

it('stops attempting snapshot recovery after three transient failures', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  const { db, socket, reads, snapshotReads, writes } = await _startWithPendingTaunts();
  reads[0](Response.json([]));
  const game = _recoverOpeningCheckpoint(writes[0], db, socket);
  await flush();
  snapshotReads[0].reply(Response.json({ message: 'Timeout' }, { status: 408 }));
  await jest.advanceTimersByTimeAsync(1000);
  snapshotReads[1].reply(Response.json({ message: 'Offline' }, { status: 503 }));
  await jest.advanceTimersByTimeAsync(2000);
  snapshotReads[2].reply(Response.json({ message: 'Still offline' }, { status: 503 }));
  await jest.advanceTimersByTimeAsync(8000);
  expect(snapshotReads).toHaveLength(3);
  expect(getGame(code)).toBe(game);
  expect(serializePlayers(game, viewFor('viewer', game.players))[0]).not.toHaveProperty('customTaunts');
});

it('drops a scheduled recovery read when a new generation replaces the room', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  const { db, socket, reads, snapshotReads, writes } = await _startWithPendingTaunts();
  reads[0](Response.json([]));
  const recovered = _recoverOpeningCheckpoint(writes[0], db, socket);
  await flush();
  snapshotReads[0].reply(Response.json({ message: 'Offline' }, { status: 503 }));
  await flush();
  const replacement = await startGame({
    roomCode: code, roomId, generation: randomUUID(), seats: recovered.players, playerCount: 6, variant: 'remove_7s',
  }, db);
  await flush();
  reads[1](Response.json([]));
  await jest.advanceTimersByTimeAsync(3000);
  expect(snapshotReads).toHaveLength(1);
  expect(serializePlayers(replacement, viewFor('viewer', replacement.players))[0]).not.toHaveProperty('customTaunts');
});

it('ignores the old read when a voted rematch selects a new avatar', async () => {
  const { game, messages, socket, recordings, reads, captures, writes } = await _startWithPendingTaunts();
  game.status = 'completed';
  _openRematchVote(game);
  await handleRematchVote(code, owner, true, socket);
  await handleRematchInitiate(code, owner, getVoteSummary(code).roundId, socket);
  expect(messages.filter(frame => frame.type === 'game_init').at(-1).players[0].avatarId).toBe('avatar-16');
  await flush();
  reads[1](Response.json(recordings));
  await flush();
  captures[0].reply(Response.json(captures[0].body.p_recordings));
  await flush();
  const delta = messages.at(-1);
  expect(delta).toMatchObject({ type: 'game_delta', players: [{ playerId: owner, customTaunts: {
    given: [{ text: 'Voice 16', avatarId: 'avatar-16' }], denied: [],
  } }] });
  const saveCount = writes.length;
  reads[0](Response.json(recordings));
  await flush();
  expect(messages.at(-1)).toBe(delta);
  expect(writes).toHaveLength(saveCount);
  expect(captures).toHaveLength(1);
  expect(getGame(code).players[0].customTaunts).toEqual(delta.players[0].customTaunts);
});

it('keeps the original deal and default taunts if the optional read fails', async () => {
  const { game, reads, messages, writes } = await _startWithPendingTaunts();
  reads[0](new Response(null, { status: 403 }));
  await flush();
  expect(getGame(code)).toBe(game);
  expect(writes).toHaveLength(1);
  expect(messages.map(frame => frame.type)).toEqual(['game_init']);
  expect(serializePlayers(game, viewFor('viewer', game.players))[0]).not.toHaveProperty('customTaunts');
});

it.each(['denied', 'closed generation'])('keeps the deal playable if capture returns %s', async reason => {
  const { game, messages, socket, recordings, reads, captures, writes } = await _startWithPendingTaunts();
  reads[0](Response.json(recordings));
  await flush();
  captures[0].reply(reason === 'denied' ? new Response(null, { status: 403 }) : Response.json(null));
  await flush();
  expect(messages.map(frame => frame.type)).toEqual(['game_init']);
  expect(serializePlayers(game, viewFor('viewer', game.players))[0]).not.toHaveProperty('customTaunts');
  await _giveTurnToBot(socket);
  expect(writes[1].p_event.changes).toEqual([[['currentTurnPlayerId'], 'bot-2']]);
});

it('discards a capture acknowledgement after a different deal takes over the same room', async () => {
  const { db, game, recordings, reads, captures, messages, writes } = await _startWithPendingTaunts();
  reads[0](Response.json(recordings));
  await flush();
  const nextGeneration = randomUUID();
  const replacement = await startGame({
    roomCode: code, roomId, generation: nextGeneration, seats: game.players,
    playerCount: 6, variant: 'remove_7s',
  }, db);
  captures[0].reply(Response.json(captures[0].body.p_recordings));
  await flush();
  expect(messages.map(frame => frame.type)).toEqual(['game_init']);
  expect(writes.map(write => write.p_generation)).toEqual([generation, nextGeneration]);
  expect(serializePlayers(game, viewFor('viewer', game.players))[0]).not.toHaveProperty('customTaunts');
  expect(serializePlayers(replacement, viewFor('viewer', replacement.players))[0]).not.toHaveProperty('customTaunts');
  reads[1](Response.json([]));
  await flush();
});

it('keeps recordings off a mismatched player or avatar', async () => {
  const { game, messages, recordings, reads, captures } = await _startWithPendingTaunts();
  reads[0](Response.json(recordings));
  await flush();
  const [seat] = captures[0].body.p_recordings;
  captures[0].reply(Response.json([{ ...seat, avatarId: 'avatar-16' }, { ...seat, playerId: 'different-player' }]));
  await flush();
  expect(messages.map(frame => frame.type)).toEqual(['game_init']);
  expect(serializePlayers(game, viewFor('viewer', game.players)).some(player => player.customTaunts)).toBe(false);
});
