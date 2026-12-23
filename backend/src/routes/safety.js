'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireAuth, requireRegisteredUser } = require('../middleware/auth');
const { getSupabaseClient } = require('../db/supabase');
const { rateLimitHandler } = require('../middleware/rateLimitHandler');
const { getPlayerIdentifier } = require('../rooms/roomBlocklist');
const { displayNameErrors, guestIdOf, recoveryKeyErrors } = require('../sessions/guestSessionStore');
const { sendDueAlert } = require('../safety/alerts');
const { enforcePolicy, mergeGuest, refreshOwnView, refreshPlayer, saveBlock } = require('../safety/live');
const { generatedName, isGeneratedName, suggestNames } = require('../safety/names');
const {
  SafetyUnavailableError, getPolicy, isAdult, loadPolicies, nameRefusal, runQuery, seatRefusal,
} = require('../safety/policy');
const { playerIdFrom, recentPlayers, resolveTarget } = require('../safety/records');
const { buildReport, reportErrors, reportableLines, saveReport } = require('../safety/reports');
const { UNDER_13_REFUSAL, answerErrors, newAnswer } = require('../safety/rules');
const { namesFor } = require('../safety/views');

const NEEDS = { under_13: 'refused', rules_required: 'rules' };
const NO_ACCOUNT = { error: 'Account not found.', code: 'account_not_found' };
// The body of any address that does not exist, so that it tells nothing about the player.
const NOT_FOUND = { error: 'Not found' };
const RECEIVED = { received: true };
const TOO_MANY_REPORTS = { error: 'Too many reports. Please try again in an hour.', code: 'report_limit' };
const LINE_UNKNOWN = { error: 'We have no record of that line in this room.', code: 'line_unknown' };
const ADULTS_ONLY = { error: 'Custom lines are for adults.', code: 'adults_only' };
const MAX_BLOCKS = 500;
const TOO_MANY_BLOCKS = { error: `You can block up to ${MAX_BLOCKS} players.`, code: 'block_limit' };

const router = express.Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

async function _needs(db, user, policy) {
  // A suspension has its own notice and does not replace the age or rules step.
  const missing = NEEDS[seatRefusal({ ...policy, restrictions: {} })];
  if (missing) return missing;
  if (user.isGuest || isAdult(policy)) return null;
  const [profile] = await runQuery(db.from('user_profiles').select('display_name').eq('id', user.id));
  return isGeneratedName(profile?.display_name) ? null : 'name';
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

// playerId → their last block or unblock, and "reports playerId" → their last report, once it has settled.
const _lastChanges = new Map();

/** Runs the changes of one key one after the other, so that the last one counts in the database and in memory. */
async function _inTurn(key, change) {
  const result = Promise.resolve(_lastChanges.get(key)).then(change);
  const settled = result.catch(() => {});
  _lastChanges.set(key, settled);
  try {
    return await result;
  } finally {
    if (_lastChanges.get(key) === settled) _lastChanges.delete(key);
  }
}

/** The name the blocker knew this player by, as far as they may still see it. */
function _knownName(viewerId, { blocked_id: playerId, known_name: name }) {
  const mayRead = isAdult(getPolicy(viewerId)) || isGeneratedName(name);
  const { removedNames } = getPolicy(playerId);
  return mayRead && !nameRefusal(name, { removedNames }) ? name : generatedName(playerId);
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
    await runQuery(db.rpc('save_safety_answer', {
      p_user_id: req.user.id, p_age_group: ageGroup, p_rules_version: rulesVersion,
    }));
    // Read back, because an answer that was saved earlier can stand.
    const status = await _status(db, req.user);
    refreshPlayer(req.user.id);
    void enforcePolicy(req.user.id);
    res.json(status);
  } catch (error) {
    if (error.cause?.code === 'P0002') return res.status(404).json(NO_ACCOUNT);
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
    const [profile] = await runQuery(db.from('user_profiles').update({ display_name: name }).eq('id', req.user.id).select('id'));
    if (!profile) return res.status(404).json(NO_ACCOUNT);
    refreshPlayer(req.user.id);
    res.json({ displayName: name });
  } catch (error) {
    next(error);
  }
});

router.get('/people', requireAuth, async (req, res, next) => {
  const viewerId = getPlayerIdentifier(req.user);
  try {
    const db = getSupabaseClient();
    const [recent, blocks] = await Promise.all([
      recentPlayers(db, viewerId),
      runQuery(db.from('player_blocks').select('blocked_id, known_name').eq('blocker_id', viewerId)
        .order('created_at', { ascending: false })),
    ]);
    const others = [...recent.map(({ playerId }) => playerId), ...blocks.map((block) => block.blocked_id)];
    await loadPolicies(db, [{ playerId: viewerId, answer: req.user.answer }, ...others.map((playerId) => ({ playerId }))]);
    const names = await namesFor(db, viewerId, recent, req.user.answer);
    res.json({
      recent: recent.map(({ playerId, roomCode, lastSeenAt }) => ({ playerId, name: names.get(playerId), roomCode, lastSeenAt })),
      blocked: blocks.map((block) => ({ playerId: block.blocked_id, name: _knownName(viewerId, block) })),
    });
  } catch (error) {
    next(error);
  }
});

async function _block(db, user, body) {
  const blockerId = getPlayerIdentifier(user);
  await loadPolicies(db, [{ playerId: blockerId, answer: user.answer }]);
  const target = await resolveTarget(db, blockerId, body);
  if (!target) return [404, NOT_FOUND];
  const { blocked } = getPolicy(blockerId);
  if (blocked.has(target.playerId)) {
    // The load above can have found a block whose first answer got lost.
    refreshOwnView(blockerId, [target.playerId]);
    return [200, { blocked: true }];
  }
  if (blocked.size >= MAX_BLOCKS) return [409, TOO_MANY_BLOCKS];
  await saveBlock(db, db.from('player_blocks').upsert({
    blocker_id: blockerId, blocked_id: target.playerId, blocker_is_guest: user.isGuest, known_name: target.name,
  }, { onConflict: 'blocker_id,blocked_id', ignoreDuplicates: true }), { blockerId, blockedId: target.playerId, blocked: true });
  return [200, { blocked: true }];
}

router.post('/block', requireAuth, async (req, res, next) => {
  try {
    const [status, reply] = await _inTurn(getPlayerIdentifier(req.user),
      () => _block(getSupabaseClient(), req.user, req.body || {}));
    res.status(status).json(reply);
  } catch (error) {
    next(error);
  }
});

async function _unblock(db, blockerId, blockedId) {
  await saveBlock(db, db.from('player_blocks').delete().eq('blocker_id', blockerId).eq('blocked_id', blockedId),
    { blockerId, blockedId, blocked: false });
}

router.post('/unblock', requireAuth, async (req, res, next) => {
  const blockerId = getPlayerIdentifier(req.user);
  const blockedId = playerIdFrom(req.body?.playerId);
  try {
    if (blockedId) await _inTurn(blockerId, () => _unblock(getSupabaseClient(), blockerId, blockedId));
    res.json({ blocked: false });
  } catch (error) {
    next(error);
  }
});

// The key alone proves whose guest it was, so this works after a restart has forgotten the guest's token.
router.post('/merge-guest', requireRegisteredUser, async (req, res, next) => {
  const { guestRecoveryKey } = req.body || {};
  const errors = recoveryKeyErrors(guestRecoveryKey);
  if (errors.length > 0) return res.status(400).json({ error: 'Validation failed', details: errors });
  const _merge = () => mergeGuest(getSupabaseClient(), guestIdOf(guestRecoveryKey), req.user.id);
  try {
    const hasEveryBlock = await _merge();
    if (!hasEveryBlock()) await _merge();
    res.json({ merged: true });
  } catch (error) {
    next(error);
  }
});

const _playerOf = (req) => getPlayerIdentifier(req.user);

/** No headers, so that the three limits on reports answer alike. */
function _hourlyLimit(name, route, max, message, keyGenerator = _playerOf) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    max,
    standardHeaders: false,
    legacyHeaders: false,
    keyGenerator,
    message,
    handler: rateLimitHandler(name, `POST /api/safety${route}`),
  });
}

const reportRequestLimiter = _hourlyLimit('report-request', '/reports', 20, TOO_MANY_REPORTS);
const reportPlayerLimiter = _hourlyLimit('report-player', '/reports', 10, TOO_MANY_REPORTS);
const reportAddressLimiter = _hourlyLimit('report-address', '/reports', 30, TOO_MANY_REPORTS, (req) => req.ip);
const linesLimiter = _hourlyLimit('report-lines', '/lines', 60, {
  error: 'Too many requests. Please try again in an hour.', code: 'lines_limit',
});

/** Returns false when this limit refused the request, which then has its answer. */
function _isWithin(limiter, req, res) {
  return new Promise((resolve, reject) => {
    limiter(req, res, (error) => (error ? reject(error) : resolve(true))).then(() => resolve(false));
  });
}

// Anyone may report, so nothing here asks what the player may do.
async function _report(req, res) {
  const db = getSupabaseClient();
  const reporter = { reporterId: _playerOf(req), reporterIsGuest: req.user.isGuest };
  const { report, isRepeat, refusal } = await buildReport(db, reporter, req.body);
  if (refusal === 'line_unknown') return res.status(400).json(LINE_UNKNOWN);
  if (refusal) return res.status(404).json(NOT_FOUND);
  if (!isRepeat) {
    // Only here, so that they count only new reports that are about to be saved.
    for (const limiter of [reportPlayerLimiter, reportAddressLimiter]) if (!await _isWithin(limiter, req, res)) return;
    await saveReport(db, report);
    void sendDueAlert(db);
  }
  res.status(201).json(RECEIVED);
}

router.post('/reports', requireAuth, reportRequestLimiter, async (req, res, next) => {
  const errors = reportErrors(req.body || {});
  if (errors.length > 0) return res.status(400).json({ error: 'Validation failed', details: errors });
  try {
    // One at a time, so that the same report sent twice counts once. A slow one must not hold up a block.
    await _inTurn(`reports ${_playerOf(req)}`, () => _report(req, res));
  } catch (error) {
    next(error);
  }
});

router.post('/lines', requireAuth, linesLimiter, async (req, res, next) => {
  const playerId = getPlayerIdentifier(req.user);
  try {
    const db = getSupabaseClient();
    await loadPolicies(db, [{ playerId, answer: req.user.answer }]);
    if (!isAdult(getPolicy(playerId))) return res.status(403).json(ADULTS_ONLY);
    const lines = await reportableLines(db, playerId, req.body || {});
    if (!lines) return res.status(404).json(NOT_FOUND);
    res.json({ lines });
  } catch (error) {
    next(error);
  }
});

router.use((error, _req, res, next) => {
  if (!(error instanceof SafetyUnavailableError)) return next(error);
  res.status(error.statusCode).json({ error: error.message, code: error.code });
});

module.exports = router;
