const request = require('supertest');
const express = require('express');
const router = require('../routes/rewards');
const { getSupabaseClient } = require('../db/supabase');
const { createGuestSession } = require('../sessions/guestSessionStore');
jest.mock('../db/supabase', () => ({ getSupabaseClient: jest.fn() }));
const app = express().use(express.json()).use('/r', router);
it('rejects guest equipment and claims', async () => {
  const { token } = createGuestSession('Guest');
  await request(app)
    .patch('/r/equipment')
    .set('Authorization', 'Bearer ' + token)
    .send({ avatarId: 'avatar-13' })
    .expect(403);
  await request(app)
    .post('/r/claim')
    .set('Authorization', 'Bearer ' + token)
    .send({ receipts: [] })
    .expect(403);
});
it('uses the authenticated account for progress', async () => {
  const rpc = jest.fn().mockResolvedValue({ data: { total: 5 } });
  getSupabaseClient.mockReturnValue({
    rpc,
    auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
  });
  await request(app).get('/r/me?owner=other').set('Authorization', 'Bearer member').expect(200, { total: 5 });
  expect(rpc).toHaveBeenCalledWith('reward_progress', { owner: 'owner' });
});

it('acknowledges only the earned gift the player finished opening', async () => {
  const upsert = jest.fn().mockResolvedValue({ error: null });
  const from = jest.fn().mockReturnValue({ upsert });
  getSupabaseClient.mockReturnValue({
    auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
    rpc: async () => ({ data: { owned: ['last-train-home', 'avatar-13'] } }),
    from,
  });
  await request(app).post('/r/seen/avatar-14').set('Authorization', 'Bearer member').expect(403);
  expect(from).not.toHaveBeenCalled();
  await request(app).post('/r/seen/avatar-13').set('Authorization', 'Bearer member')
    .send({ owner: 'other' }).expect(200, { ids: ['avatar-13'] });
  expect(from).toHaveBeenCalledWith('reward_reveals');
  expect(upsert).toHaveBeenCalledWith(
    [{ account_id: 'owner', reward_id: 'avatar-13' }],
    { onConflict: 'account_id,reward_id', ignoreDuplicates: true },
  );
});

it.each([0, 1])('carries over only owned gifts from this account’s redeemed receipts when %i receipts count toward its total', async confirmed => {
  const mine = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  const owned = ['impossible-hotel', 'last-train-home', 'avatar-13'];
  const upsert = jest.fn().mockResolvedValue({ error: null });
  const byReceipts = jest.fn().mockResolvedValue({ data: [{ receipt: mine }] });
  const byAccount = jest.fn().mockReturnValue({ in: byReceipts });
  getSupabaseClient.mockReturnValue({
    auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
    rpc: jest.fn().mockResolvedValueOnce({ data: [{ settled: [mine, other], confirmed }] })
      .mockResolvedValueOnce({ data: { owned, unseen: owned } }),
    from: table => table === 'reward_finishes'
      ? { select: () => ({ eq: byAccount }) } : { upsert },
  });
  const { body } = await request(app).post('/r/claim').set('Authorization', 'Bearer member')
    .send({ receipts: [mine, other], seen: { 'impossible-hotel': mine, 'last-train-home': other, 'avatar-16': mine } })
    .expect(200);
  expect(byAccount).toHaveBeenCalledWith('redeemed_by', 'owner');
  expect(byReceipts).toHaveBeenCalledWith('receipt', [mine, other]);
  expect(upsert).toHaveBeenCalledWith([{ account_id: 'owner', reward_id: 'impossible-hotel' }], expect.any(Object));
  expect(body.progress).toEqual({ owned, unseen: ['last-train-home', 'avatar-13'] });
});
