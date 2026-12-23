'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { rateLimitHandler } = require('../middleware/rateLimitHandler');
const { requireRegisteredUser } = require('../middleware/auth');
const { getSupabaseClient } = require('../db/supabase');
const { loadPolicies } = require('../safety/policy');
const { MAX_LINE_LENGTH, getTauntSlots, lineRefusal, saveTaunt } = require('../services/customTaunts');

const router = express.Router();

/** Clearing a line always works, so it needs no safety check and uses up no save. */
function _isClear({ method, body }) {
  return method === 'PUT' && typeof body?.text === 'string' && !body.text.trim();
}

function _hourlyLimit(name, max, message, skip) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res, next, options) => rateLimitHandler(name, `${req.method} /api/taunts${req.route.path}`)(req, res, next, options),
    keyGenerator: (req) => req.user.id,
    message,
    skip,
  });
}

const saveLimiter = _hourlyLimit('taunt-save', 12, { error: 'Too many save attempts. Please try again in an hour.', code: 'save_rate_limited' }, _isClear);
const refusalLimiter = _hourlyLimit('taunt-refusal', 30, { error: "You can't use that line. Please try again in an hour.", code: 'text_refused_limited' });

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

/** Answers a line that may not be saved here, so that it does not use up one of the hour's saves. */
async function _checkLine(req, res, next) {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  // saveTaunt refuses a text of the wrong kind or length.
  if (!text || [...text].length > MAX_LINE_LENGTH) return next();
  try {
    // Someone on Home is in no room, so memory holds nothing about them.
    await loadPolicies(getSupabaseClient(), [{ playerId: req.user.id }]);
  } catch (error) {
    return _failure(res, error);
  }
  const refusal = lineRefusal(req.user.id, text);
  if (!refusal) return next();
  const refuse = () => _failure(res, refusal);
  return refusal.code === 'text_refused' ? refusalLimiter(req, res, refuse) : refuse();
}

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

router.post('/me/:outcome', requireRegisteredUser, _checkLine, saveLimiter, _save);
router.put('/me/:outcome/:slot', requireRegisteredUser, _checkLine, saveLimiter, _save);

module.exports = router;
