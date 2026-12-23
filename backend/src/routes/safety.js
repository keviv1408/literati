'use strict';

const express = require('express');
const { requireAuth, requireRegisteredUser } = require('../middleware/auth');
const { getSupabaseClient } = require('../db/supabase');
const { getPlayerIdentifier } = require('../rooms/roomBlocklist');
const { displayNameErrors } = require('../sessions/guestSessionStore');
const { isGeneratedName, suggestNames } = require('../safety/names');
const { SafetyUnavailableError, getPolicy, isAdult, loadPolicies, nameRefusal, seatRefusal } = require('../safety/policy');
const { UNDER_13_REFUSAL, answerErrors, newAnswer } = require('../safety/rules');

const REQUEST_LIMIT_MS = 3000;
const NEEDS = { under_13: 'refused', rules_required: 'rules' };
const NO_ACCOUNT = { error: 'Account not found.', code: 'account_not_found' };

const router = express.Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

function _unavailable(error) {
  console.error('[safety] Database request failed:', error);
  return new SafetyUnavailableError(error);
}

async function _needs(db, user, policy) {
  // A suspension has its own notice and does not replace the age or rules step.
  const missing = NEEDS[seatRefusal({ ...policy, restrictions: {} })];
  if (missing) return missing;
  if (user.isGuest || isAdult(policy)) return null;
  const { data, error } = await db.from('user_profiles').select('display_name').eq('id', user.id)
    .abortSignal(AbortSignal.timeout(REQUEST_LIMIT_MS)).maybeSingle();
  if (error) throw _unavailable(error);
  return isGeneratedName(data?.display_name) ? null : 'name';
}

async function _status(db, user) {
  const playerId = getPlayerIdentifier(user);
  await loadPolicies(db, [{ playerId, answer: user.answer }]);
  const policy = getPolicy(playerId);
  return {
    ageGroup: policy.ageGroup,
    rulesVersion: policy.rulesVersion,
    needs: await _needs(db, user, policy),
    restrictions: Object.entries(policy.restrictions).map(([kind, { expiresAt }]) => ({ kind, expiresAt })),
  };
}

// Public, because a guest picks a name before they have a token.
router.get('/names', (_req, res) => {
  res.json({ names: suggestNames(6) });
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    res.json(await _status(getSupabaseClient(), req.user));
  } catch (error) {
    next(error);
  }
});

router.post('/agree', requireRegisteredUser, async (req, res, next) => {
  const errors = answerErrors(req.body || {});
  if (errors.length > 0) return res.status(400).json({ error: 'Validation failed', details: errors });
  const { ageGroup, rulesVersion } = newAnswer(req.body);
  try {
    const db = getSupabaseClient();
    const { error } = await db.rpc('save_safety_answer', {
      p_user_id: req.user.id, p_age_group: ageGroup, p_rules_version: rulesVersion,
    }).abortSignal(AbortSignal.timeout(REQUEST_LIMIT_MS));
    if (error?.code === 'P0002') return res.status(404).json(NO_ACCOUNT);
    if (error) throw _unavailable(error);
    // Read back, because an answer that was saved earlier can stand.
    res.json(await _status(db, req.user));
  } catch (error) {
    next(error);
  }
});

router.post('/name', requireRegisteredUser, async (req, res, next) => {
  const { displayName } = req.body || {};
  const errors = displayNameErrors(displayName);
  if (errors.length > 0) return res.status(400).json({ error: 'Validation failed', details: errors });
  const name = displayName.trim();
  try {
    const db = getSupabaseClient();
    await loadPolicies(db, [{ playerId: req.user.id }]);
    const policy = getPolicy(req.user.id);
    if (policy.ageGroup === 'under_13') return res.status(403).json(UNDER_13_REFUSAL);
    const refusal = nameRefusal(name, policy);
    if (refusal) return res.status(400).json(refusal);
    const { data, error } = await db.from('user_profiles').update({ display_name: name })
      .eq('id', req.user.id).select('id').abortSignal(AbortSignal.timeout(REQUEST_LIMIT_MS)).maybeSingle();
    if (error) throw _unavailable(error);
    if (!data) return res.status(404).json(NO_ACCOUNT);
    res.json({ displayName: name });
  } catch (error) {
    next(error);
  }
});

router.use((error, _req, res, next) => {
  if (!(error instanceof SafetyUnavailableError)) return next(error);
  res.status(error.statusCode).json({ error: error.message, code: error.code });
});

module.exports = router;
