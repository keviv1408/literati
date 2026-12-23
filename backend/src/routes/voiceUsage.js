'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { getSupabaseClient } = require('../db/supabase');
const { requireRegisteredUser } = require('../middleware/auth');
const { getVoiceBalance } = require('../lib/daily');
const { onVoiceJoined, onVoiceLeft } = require('../safety/voiceLimits');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function _signedByDaily(req, secret) {
  const timestamp = req.get('X-Webhook-Timestamp');
  const signature = req.get('X-Webhook-Signature');
  if (!timestamp || !signature) return false;
  const expected = createHmac('sha256', Buffer.from(secret, 'base64'))
    .update(timestamp + '.' + JSON.stringify(req.body)).digest();
  const received = Buffer.from(signature, 'base64');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

async function receiveDailyEvent(req, res, next) {
  const secret = process.env.DAILY_WEBHOOK_HMAC;
  if (!secret) return res.sendStatus(503);
  if (!_signedByDaily(req, secret)) return res.sendStatus(401);
  if (req.body.test === 'test') return res.sendStatus(200);
  const { type, payload } = req.body;
  if (type !== 'participant.joined' && type !== 'participant.left') return res.sendStatus(200);
  if (!uuid.test(payload?.user_id) || typeof payload.room !== 'string') return res.sendStatus(200);
  const room = /^(?:literati-voice-([A-Z0-9]{6})|([A-Z0-9]{6}-[a-f0-9]{32}))$/.exec(payload.room);
  if (!room) return res.sendStatus(200);
  const duration = type === 'participant.left' ? payload.duration : null;
  if (!uuid.test(payload.session_id) || !Number.isFinite(payload.joined_at) ||
      (type === 'participant.left' && (!Number.isFinite(duration) || duration < 0))) return res.sendStatus(400);
  const { user_id: playerId, session_id: sessionId, joined_at: joinedAt } = payload;
  // Not awaited, because Daily stops sending events to an address that answers late.
  const visit = { roomName: payload.room, playerId, sessionId, joinedAt: joinedAt * 1000 };
  if (type === 'participant.joined') void onVoiceJoined(visit);
  else void onVoiceLeft({ ...visit, leftAt: (joinedAt + duration) * 1000 });
  try {
    const { error } = await getSupabaseClient().rpc('record_voice_participation', {
      p_account_id: payload.user_id,
      p_room_code: room[1] || room[2],
      p_session_id: payload.session_id,
      p_joined_at: payload.joined_at,
      p_duration: duration,
    });
    if (error) throw error;
    return res.sendStatus(200);
  } catch (error) {
    return next(error);
  }
}

const usageRouter = express.Router();
usageRouter.get('/balance', requireRegisteredUser, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store').json(await getVoiceBalance(req.user.id));
  } catch (error) {
    next(error);
  }
});

module.exports = { receiveDailyEvent, usageRouter };
