'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { rateLimitHandler } = require('../middleware/rateLimitHandler');
const { requireRegisteredUser } = require('../middleware/auth');
const { getSupabaseClient } = require('../db/supabase');
const { getTauntSlots, saveTaunt } = require('../services/customTaunts');

const router = express.Router();
const saveLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => rateLimitHandler('taunt-save', `${req.method} /api/taunts${req.route.path}`)(req, res, next, options),
  keyGenerator: (req) => req.user.id,
  message: { error: 'Too many save attempts. Please try again in an hour.', code: 'save_rate_limited' },
});

function _failure(res, error) {
  return res.status(error.statusCode || 503).json({ error: error.statusCode ? error.message : 'Custom taunts are temporarily unavailable.', ...(error.code ? { code: error.code } : {}) });
}

router.get('/me', requireRegisteredUser, async (req, res) => {
  try {
    return res.json(await getTauntSlots(req.user.id, getSupabaseClient(), req.query.avatarId));
  } catch (error) {
    return _failure(res, error);
  }
});

async function _save(req, res) {
  if (req.params.slot !== undefined && !/^(0|[1-9]\d*)$/.test(req.params.slot)) {
    return res.status(400).json({ error: 'Choose a valid taunt slot.' });
  }
  try {
    const slot = await saveTaunt({
      userId: req.user.id,
      outcome: req.params.outcome,
      slot: Number(req.params.slot ?? -1),
      text: req.body?.text,
      avatarId: req.body?.avatarId,
    }, getSupabaseClient());
    return res.json({ slot });
  } catch (error) {
    return _failure(res, error);
  }
}

router.post('/me/:outcome', requireRegisteredUser, saveLimiter, _save);
router.put('/me/:outcome/:slot', requireRegisteredUser, saveLimiter, _save);

module.exports = router;
