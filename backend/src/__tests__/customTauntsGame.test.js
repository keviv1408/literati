const { createClient } = require('@supabase/supabase-js');
const { _setSupabaseClient } = require('../db/supabase');
const { startGame, handleRematchInitiate, handleRematchVote, _openRematchVote, cancelTurnTimer } = require('../game/gameSocketServer');
const { registerConnection, _clearAll: clearGames } = require('../game/gameStore');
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

it('starts with the validated seat avatar and loads the newly equipped avatar on a voted rematch', async () => {
  const owner = '11111111-1111-4111-8111-111111111111';
  const code = 'TAUNT2';
  const recordings = Array.from({ length: 16 }, (_, i) => ({
    user_id: owner, avatar_id: `avatar-${i + 1}`, outcome: 'given', slot: 0,
    text: `Voice ${i + 1}`, audio_path: `${owner}/${i + 1}.wav`,
  }));
  const fetch = jest.fn(async (url, options) => {
    switch (new URL(url).pathname.split('/').at(-1)) {
      case 'reward_progress': return Response.json({ owned: ['avatar-16'] });
      case 'user_profiles': return Response.json([{ id: owner, avatar_id: 'avatar-16' }]);
      case 'user_avatar_taunts': return Response.json(recordings);
      case 'rooms': return Response.json({ code });
      case 'save_game_update':
      case 'approve_game_rematch': return Response.json(true);
      default: throw new Error(`Unexpected ${options.method} ${url}`);
    }
  });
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
  registerConnection(code, owner, socket);
  try {
    const game = await startGame({ roomCode: code, roomId: code, seats, playerCount: 6, variant: 'remove_7s' }, db);
    const player = game.players[0];
    expect(player.avatarId).toMatch(/^avatar-([1-9]|1[0-2])$/);
    expect(player.customTaunts.given.map(line => line.avatarId)).toEqual([player.avatarId]);
    game.status = 'completed';
    _openRematchVote(game);
    await handleRematchVote(code, owner, true, socket);
    await handleRematchInitiate(code, owner, getVoteSummary(code).roundId, socket);
    const rematchPlayer = messages.find(frame => frame.type === 'game_init')?.players[0];
    expect(rematchPlayer).toMatchObject({ avatarId: 'avatar-16', customTaunts: {
      given: [{ text: 'Voice 16', avatarId: 'avatar-16' }], denied: [],
    } });
  } finally {
    cancelTurnTimer(code);
    clearRematch(code);
    clearGames();
    _setSupabaseClient(null);
  }
});
