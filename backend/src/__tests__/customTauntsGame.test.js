const { createClient } = require('@supabase/supabase-js');
const { setImmediate: flush } = require('node:timers/promises');
const { _setSupabaseClient } = require('../db/supabase');
const { startGame, handleRematchInitiate, handleRematchVote, _openRematchVote, cancelTurnTimer } = require('../game/gameSocketServer');
const { getGame, registerConnection, _clearAll: clearGames } = require('../game/gameStore');
const { enableCompactUpdates, sendGameInit } = require('../game/gameBroadcast');
const { clearRematch, getVoteSummary } = require('../game/rematchStore');
const { createGameState, serializePlayers, buildPersistedSnapshot, restoreGameState } = require('../game/gameState');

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
  expect(serializePlayers(game)[0].customTaunts).toEqual(customTaunts);
  expect(serializePlayers(game)[1]).not.toHaveProperty('customTaunts');
  const snapshot = buildPersistedSnapshot(game);
  snapshot.players[0].customTaunts = {
    ...customTaunts,
    denied: [{ text: 'Another avatar', avatarId: 'avatar-4', audioUrl: 'https://media.example/other.wav' }],
  };
  const restored = restoreGameState(snapshot, 'TAUNT1', 'room');
  expect(serializePlayers(restored)[0].customTaunts).toEqual(customTaunts);
});

const owner = '11111111-1111-4111-8111-111111111111';
const code = 'TAUNT2';

async function _startWithPendingTaunts() {
  const recordings = Array.from({ length: 16 }, (_, i) => ({
    user_id: owner, avatar_id: `avatar-${i + 1}`, outcome: 'given', slot: 0,
    text: `Voice ${i + 1}`, audio_path: `${owner}/${i + 1}.wav`,
  }));
  const reads = [];
  const writes = [];
  const fetch = async (url, options) => {
    switch (new URL(url).pathname.split('/').at(-1)) {
      case 'reward_progress': return Response.json({ owned: ['avatar-16'] });
      case 'user_profiles': return Response.json([{ id: owner, avatar_id: 'avatar-16' }]);
      case 'user_avatar_taunts': return new Promise(resolve => reads.push(resolve));
      case 'rooms': return Response.json({ code, game_start_id: 'rematch' });
      case 'save_game_update':
        writes.push(JSON.parse(options.body));
        return Response.json(true);
      case 'approve_game_rematch': return Response.json(true);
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
  const game = await startGame({ roomCode: code, roomId: code, generation: 'opening', seats, playerCount: 6, variant: 'remove_7s' }, db);
  sendGameInit(game, owner, socket);
  await flush();
  return { db, game, messages, socket, recordings, reads, writes };
}

afterEach(() => {
  cancelTurnTimer(code);
  clearRematch(code);
  clearGames();
  _setSupabaseClient(null);
});

it('deals before recordings arrive, then sends and journals the taunts for the validated avatar', async () => {
  const { game, messages, socket, recordings, reads, writes } = await _startWithPendingTaunts();
  const player = game.players[0];
  expect(player.avatarId).toMatch(/^avatar-([1-9]|1[0-2])$/);
  expect(writes[0].p_checkpoint.players[0]).not.toHaveProperty('customTaunts');
  expect(messages[0].myHand).toHaveLength(8);
  expect(messages[0].players[0]).not.toHaveProperty('customTaunts');

  reads[0](Response.json(recordings));
  await flush();
  expect(player.customTaunts.given.map(line => line.avatarId)).toEqual([player.avatarId]);
  expect(messages.at(-1)).toEqual({ type: 'game_delta', players: [{ playerId: owner, customTaunts: player.customTaunts }] });
  expect(writes[1].p_event.changes).toEqual([[['players', '0', 'customTaunts'], player.customTaunts]]);
  sendGameInit(game, owner, socket);
  expect(messages.at(-1).players[0].customTaunts).toEqual(player.customTaunts);
});

it('ignores the old read when a voted rematch selects a new avatar', async () => {
  const { game, messages, socket, recordings, reads, writes } = await _startWithPendingTaunts();
  game.status = 'completed';
  _openRematchVote(game);
  await handleRematchVote(code, owner, true, socket);
  await handleRematchInitiate(code, owner, getVoteSummary(code).roundId, socket);
  expect(messages.filter(frame => frame.type === 'game_init').at(-1).players[0].avatarId).toBe('avatar-16');
  await flush();
  reads[1](Response.json(recordings));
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
  expect(getGame(code).players[0].customTaunts).toEqual(delta.players[0].customTaunts);
});

it('keeps the original deal and default taunts if the optional read fails', async () => {
  const { game, reads, messages, writes } = await _startWithPendingTaunts();
  reads[0](new Response(null, { status: 403 }));
  await flush();
  expect(getGame(code)).toBe(game);
  expect(writes).toHaveLength(1);
  expect(messages.map(frame => frame.type)).toEqual(['game_init']);
  expect(serializePlayers(game)[0]).not.toHaveProperty('customTaunts');
});

it('discards a late response when a different deal takes over the same room', async () => {
  const { db, game, recordings, reads, messages, writes } = await _startWithPendingTaunts();
  const replacement = await startGame({
    roomCode: code, roomId: code, generation: 'replacement', seats: game.players,
    playerCount: 6, variant: 'remove_7s',
  }, db);
  reads[0](Response.json(recordings));
  await flush();
  expect(messages.map(frame => frame.type)).toEqual(['game_init']);
  expect(writes.map(write => write.p_generation)).toEqual(['opening', 'replacement']);
  expect(serializePlayers(game)[0]).not.toHaveProperty('customTaunts');
  expect(serializePlayers(replacement)[0]).not.toHaveProperty('customTaunts');
  reads[1](Response.json([]));
  await flush();
});
