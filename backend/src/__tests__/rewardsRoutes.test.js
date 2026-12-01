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
    { account_id: 'owner', reward_id: 'avatar-13' },
    { onConflict: 'account_id,reward_id', ignoreDuplicates: true },
  );
});
