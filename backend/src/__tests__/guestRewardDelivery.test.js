const { deliverGuestReceipts, rematchPreferences, validateGameAvatars } = require('../services/rewards');
it('sends a receipt only on its guest seat connection', async () => {
  const send = jest.fn();
  const sockets = new Map([
    ['guest', 'guest socket'],
    ['spectator', 'spectator socket'],
  ]);
  const db = {
    from: () => ({
      select: () => ({
        eq: () => ({
          not: () => ({ is: async () => ({ data: [{ seat_player_id: 'guest', receipt: 'private' }] }) }),
        }),
      }),
    }),
  };
  await deliverGuestReceipts(db, 'generation', sockets, send);
  expect(send.mock.calls).toEqual([['guest socket', { type: 'reward_receipt', receipt: 'private' }]]);
});

it.each([
  ['avatar-13', 'avatar-2'],
  ['avatar-2', 'avatar-13'],
])('keeps an occupied %s when another player requests it', async (occupied, previous) => {
  const seats = [
    { playerId: 'changing', avatarId: previous },
    { playerId: 'owner', avatarId: occupied },
  ];
  const db = _profilesForRound([{ id: 'changing', avatar_id: occupied }]);
  const result = await rematchPreferences(db, seats, 'round');
  expect(result[1].avatarId).toBe(occupied);
  expect(result[0].avatarId).not.toBe(occupied);
  if (previous === 'avatar-13') expect(result[0].avatarId).not.toBe(previous);
});

function _profilesForRound(data) {
  return { from: () => ({ select: () => ({ eq: (key, round) => ({
    in: async () => ({ data: key === 'avatar_equip_round' && round === 'round' ? data : [] }),
  }) }) }) };
}

it('retains the room choice unless the owner equips an avatar for this rematch', async () => {
  const seats = [{ playerId: 'owner', avatarId: 'avatar-2' }];
  const db = _profilesForRound([{ id: 'owner', avatar_id: 'avatar-13' }]);
  expect(await rematchPreferences(db, seats, 'earlier-round')).toEqual(seats);
  expect(await rematchPreferences(db, seats, 'round')).toEqual([{ ...seats[0], avatarId: 'avatar-13' }]);
});


it('keeps both eligible legendary avatars and assigns starters to duplicate or ineligible seats', async () => {
  const owned = { sly: ['avatar-13'], mango: ['avatar-14'], duplicate: ['avatar-14'], locked: [] };
  const seats = [
    { playerId: 'sly', avatarId: 'avatar-13' },
    { playerId: 'mango', avatarId: 'avatar-14' },
    { playerId: 'duplicate', avatarId: 'avatar-14' },
    { playerId: 'locked', avatarId: 'avatar-14' },
    { playerId: 'guest', isGuest: true, avatarId: 'avatar-14' },
    { playerId: 'bot', isBot: true, avatarId: 'avatar-14' },
  ];
  const rpc = jest.fn(async (_, { owner }) => ({ data: { owned: owned[owner] } }));
  const validated = await validateGameAvatars({ rpc }, seats);
  expect(validated.slice(0, 2)).toEqual(seats.slice(0, 2));
  expect(new Set(validated.map(seat => seat.avatarId)).size).toBe(seats.length);
  for (const seat of validated.slice(2)) expect(seat.avatarId).toMatch(/^avatar-([1-9]|1[0-2])$/);
  expect(rpc).toHaveBeenCalledTimes(4);
});
