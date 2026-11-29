const { createGameState, serializePlayers, buildPersistedSnapshot, restoreGameState } = require('../game/gameState');

it('persists one authoritative taunt snapshot for players, spectators, and reconnects', () => {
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
  const restored = restoreGameState(snapshot, 'TAUNT1', 'room');
  expect(serializePlayers(restored)[0].customTaunts).toEqual(customTaunts);
});
