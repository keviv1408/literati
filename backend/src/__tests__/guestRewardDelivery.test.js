const { deliverGuestReceipts, rematchPreferences, validateGameAvatars } = require('../services/rewards');
it('sends a receipt only on its guest seat connection', async () => {
  const send = jest.fn();
  const sockets = new Map([
    ['guest', 'guest socket'],
    ['other', 'other player socket'],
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

it('lets a player equip the same legendary avatar as another player for a rematch', async () => {
  const seats = [
    { playerId: 'changing', avatarId: 'avatar-2' },
    { playerId: 'owner', avatarId: 'avatar-13' },
  ];
  const db = _profilesForRound([{ id: 'changing', avatar_id: 'avatar-13' }]);
  const result = await rematchPreferences(db, seats, 'round');
  expect(result.map(seat => seat.avatarId)).toEqual(['avatar-13', 'avatar-13']);
});

it('assigns a free starter when a player switches from a legendary to an occupied starter', async () => {
  const seats = [
    { playerId: 'changing', avatarId: 'avatar-13' },
    { playerId: 'owner', avatarId: 'avatar-2' },
  ];
  const db = _profilesForRound([{ id: 'changing', avatar_id: 'avatar-2' }]);
  const result = await rematchPreferences(db, seats, 'round');
  expect(result[1]).toEqual(seats[1]);
  expect(result[0].avatarId).toMatch(/^avatar-([1-9]|1[0-2])$/);
  expect(result[0].avatarId).not.toBe('avatar-2');
});

it('gives players the starters they equip for a rematch and moves the bots that wore them', async () => {
  const seats = [
    { playerId: 'one', avatarId: 'avatar-2' },
    { playerId: 'two', avatarId: 'avatar-3' },
    { playerId: 'bot_1', isBot: true, avatarId: 'avatar-10' },
    { playerId: 'bot_2', isBot: true, avatarId: 'avatar-8' },
    { playerId: 'bot_3', isBot: true, avatarId: 'avatar-1' },
  ];
  const db = _profilesForRound([{ id: 'one', avatar_id: 'avatar-10' }, { id: 'two', avatar_id: 'avatar-8' }]);
  for (let round = 0; round < 50; round++) {
    const result = await rematchPreferences(db, seats, 'round');
    const faces = result.map(seat => seat.avatarId);
    expect(faces.slice(0, 2)).toEqual(['avatar-10', 'avatar-8']);
    expect(result[4]).toEqual(seats[4]);
    expect(new Set(faces).size).toBe(seats.length);
    for (const id of faces) expect(id).toMatch(/^avatar-([1-9]|1[0-2])$/);
  }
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


it('keeps a shared legendary avatar for each owner and assigns free starters to ineligible seats', async () => {
  const owned = { sly: ['avatar-13'], mango: ['avatar-14'], duplicate: ['avatar-14'], locked: [] };
  const seats = [
    { playerId: 'sly', avatarId: 'avatar-13' },
    { playerId: 'mango', avatarId: 'avatar-14' },
    { playerId: 'duplicate', avatarId: 'avatar-14' },
    { playerId: 'locked', avatarId: 'avatar-14' },
    { playerId: 'guest', isGuest: true, avatarId: 'avatar-14' },
    { playerId: 'bot', isBot: true, avatarId: 'avatar-14' },
    { playerId: 'starter', avatarId: 'avatar-2' },
  ];
  const rpc = jest.fn(async (_, { owner }) => ({ data: { owned: owned[owner] } }));
  const validated = await validateGameAvatars({ rpc }, seats);
  expect(validated.slice(0, 3)).toEqual(seats.slice(0, 3));
  expect(validated[6]).toEqual(seats[6]);
  const starters = validated.slice(3).map(seat => seat.avatarId);
  expect(new Set(starters).size).toBe(starters.length);
  for (const id of starters) expect(id).toMatch(/^avatar-([1-9]|1[0-2])$/);
  expect(rpc).toHaveBeenCalledTimes(4);
});
