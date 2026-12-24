'use strict';

const express = require('express');
const { validate: isUuid } = require('uuid');
const { getSupabaseClient } = require('../db/supabase');
const { resolveUser } = require('../middleware/auth');
const { act, actionErrors, caseOf, openReports, playersNamed, playersWithId, retry } = require('../safety/moderation');
const { SafetyUnavailableError, runQuery } = require('../safety/policy');
const { playerIdFrom } = require('../safety/records');
const { readForSocket, withReadSignal } = require('../ws/socketRead');

const SIGN_IN_LIMIT_MS = 3000;
const REFUSALS = {
  report_closed: 'Someone already closed this report.',
  restriction_inactive: 'This restriction is already over.',
  not_possible: "This can't be done for this player any more.",
};

const router = express.Router();

async function _isModerator(req) {
  const user = await readForSocket(null, (signal) => withReadSignal(signal, () => resolveUser(req)), SIGN_IN_LIMIT_MS);
  if (!user || user.isGuest) return false;
  req.user = user;
  const rows = await runQuery(getSupabaseClient().from('moderators').select('user_id').eq('user_id', user.id));
  return rows.length > 0;
}

/** Sends everyone but a moderator on to the answer for an address that does not exist, also when the check fails. */
async function _requireModerator(req, res, next) {
  let isModerator = false;
  try {
    isModerator = await _isModerator(req);
  } catch (error) {
    console.error('[moderation] Could not check a moderator:', error.message);
  }
  if (!isModerator) return next('router');
  res.set('Cache-Control', 'no-store');
  next();
}

router.use(_requireModerator);

function _invalid(res, details) {
  return res.status(400).json({ error: 'Validation failed', details });
}

router.get('/queue', async (_req, res, next) => {
  try {
    res.json(await openReports(getSupabaseClient()));
  } catch (error) {
    next(error);
  }
});

router.post('/case', async (req, res, next) => {
  const playerId = playerIdFrom(req.body?.playerId);
  if (!playerId) return _invalid(res, ['playerId must be a UUID']);
  try {
    const found = await caseOf(getSupabaseClient(), playerId);
    if (!found) return next('router');
    res.json(found);
  } catch (error) {
    next(error);
  }
});

router.post('/search', async (req, res, next) => {
  const { name, playerId } = req.body ?? {};
  const isName = typeof name === 'string' && name.trim() !== '';
  if (!isName && !isUuid(playerId)) return _invalid(res, ['name or playerId is required']);
  try {
    const db = getSupabaseClient();
    res.json({ players: await (isName ? playersNamed(db, name) : playersWithId(db, playerIdFrom(playerId))) });
  } catch (error) {
    next(error);
  }
});

router.post('/actions', async (req, res, next) => {
  const errors = actionErrors(req.body ?? {});
  if (errors.length > 0) return _invalid(res, errors);
  try {
    const { refusal, ...result } = await act(getSupabaseClient(), req.user.id, req.body);
    if (refusal === 'not_moderator') return next('router');
    if (refusal) return res.status(409).json({ error: REFUSALS[refusal], code: refusal });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/retry', async (req, res, next) => {
  const { logId } = req.body ?? {};
  if (!isUuid(logId)) return _invalid(res, ['logId must be a UUID']);
  try {
    const result = await retry(getSupabaseClient(), logId.toLowerCase());
    if (!result) return next('router');
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.use((error, _req, res, next) => {
  if (!(error instanceof SafetyUnavailableError)) return next(error);
  res.status(error.statusCode).json({ error: error.message, code: error.code });
});

module.exports = router;
