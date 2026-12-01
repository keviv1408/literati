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
