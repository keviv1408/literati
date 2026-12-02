'use strict';

const { createHmac } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { _setSupabaseClient } = require('../db/supabase');
const { receiveDailyEvent, usageRouter } = require('../routes/voiceUsage');

const app = express().use(express.json()).post('/events', receiveDailyEvent).use('/voice', usageRouter);
const secret = Buffer.from('test webhook signing key');
const account = 'b13e7e2e-b80a-4650-9412-5e772c181a9f';
const room = 'ABC123-' + 'a'.repeat(32);
const visit = 'ab337128-d380-4a9e-b597-25719b866369';

function _event(body) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(timestamp + '.' + JSON.stringify(body)).digest('base64');
  return request(app).post('/events').set('X-Webhook-Timestamp', timestamp)
    .set('X-Webhook-Signature', signature).send(body);
}

describe('voice usage endpoints', () => {
  let rpc;
  const originalSecret = process.env.DAILY_WEBHOOK_HMAC;
  beforeEach(() => {
    process.env.DAILY_WEBHOOK_HMAC = secret.toString('base64');
    rpc = jest.fn().mockResolvedValue({ data: null, error: null });
    _setSupabaseClient({ rpc, auth: { getUser: async () => ({ data: { user: { id: account } } }) } });
  });
  afterEach(() => {
    if (originalSecret === undefined) delete process.env.DAILY_WEBHOOK_HMAC;
    else process.env.DAILY_WEBHOOK_HMAC = originalSecret;
    _setSupabaseClient(null);
  });

  it('accepts signed registration checks and rejects unsigned events', async () => {
    await _event({ test: 'test' }).expect(200);
    await request(app).post('/events').send({ type: 'participant.left' }).expect(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('records the provider session and duration for a signed leave', async () => {
    await _event({ type: 'participant.left', payload: {
      room, user_id: account, session_id: visit, joined_at: 1000.5, duration: 120,
    } }).expect(200);
    expect(rpc).toHaveBeenCalledWith('record_voice_participation', {
      p_account_id: account, p_room_code: room, p_session_id: visit, p_joined_at: 1000.5, p_duration: 120,
    });
  });

  it('reads only the signed-in account balance', async () => {
    await request(app).get('/voice/balance').expect(401);
    const balance = { remainingSeconds: 3360, totalSeconds: 3600 };
    rpc.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: balance });
    await request(app).get('/voice/balance?account_id=other').set('Authorization', 'Bearer test')
      .expect('Cache-Control', 'no-store').expect(200, balance);
    expect(rpc).toHaveBeenLastCalledWith('voice_balance', { p_account_id: account });
  });
});
