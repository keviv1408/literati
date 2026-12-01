const { deliverGuestReceipts, rematchPreferences } = require('../services/rewards');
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
