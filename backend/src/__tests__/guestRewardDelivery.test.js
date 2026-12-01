const { deliverGuestReceipts } = require('../services/rewards');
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
