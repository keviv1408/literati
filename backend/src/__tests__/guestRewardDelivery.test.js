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
  const db = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { avatar_id: occupied } }) }) }),
    }),
  };
  const result = await rematchPreferences(db, seats);
  expect(result[1].avatarId).toBe(occupied);
  expect(result[0].avatarId).not.toBe(occupied);
  if (previous === 'avatar-13') expect(result[0].avatarId).not.toBe(previous);
});
