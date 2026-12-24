'use strict';

const { getSupabaseClient } = require('../db/supabase');
const { getPlayerIdentifier } = require('../rooms/roomBlocklist');
const { closeWithNotice } = require('../ws/closeWs');
const { getPolicy, loadPolicies, seatRefusal } = require('./policy');
const { UNDER_13_REFUSAL } = require('./rules');

const REFUSALS = {
  // Pages and apps that cannot ask for an answer show this text, so it says how to get one that can.
  rules_required: { error: 'Reload the page or update the app to play.', code: 'rules_required' },
  under_13: UNDER_13_REFUSAL,
  suspended: { error: "You're suspended from Literati.", code: 'suspended' },
};

/** Why this player may not take a new seat, as { error, code, until? }, or null. Reads memory only. */
function newSeatRefusal(playerId) {
  const policy = getPolicy(playerId);
  const code = seatRefusal(policy);
  if (code === 'suspended') return { ...REFUSALS.suspended, until: policy.restrictions.suspended.expiresAt };
  return code && REFUSALS[code];
}

/** The same for a seat in a game, which stays open to a player who has not answered yet. */
function returningSeatRefusal(playerId) {
  const refusal = newSeatRefusal(playerId);
  return refusal?.code === 'rules_required' ? null : refusal;
}

function closeRefused(ws, { error, ...details }) {
  if (ws.readyState === 1 /* OPEN */) ws.send(JSON.stringify({ type: 'error', message: error, ...details }));
  closeWithNotice(ws, details.code === 'suspended' ? 4016 : 4015, error);
}

/** False once it has told the player why they may not take a new seat. */
async function admitsNewSeat(req, res) {
  const playerId = getPlayerIdentifier(req.user);
  try {
    await loadPolicies(getSupabaseClient(), [{ playerId, answer: req.user.answer }]);
  } catch (error) {
    res.status(503).json({ error: error.message, code: error.code });
    return false;
  }
  const refusal = newSeatRefusal(playerId);
  if (refusal) res.status(403).json(refusal);
  return !refusal;
}

/** Runs after requireAuth. */
async function requireSeat(req, res, next) {
  if (await admitsNewSeat(req, res)) next();
}

module.exports = { newSeatRefusal, returningSeatRefusal, closeRefused, admitsNewSeat, requireSeat };
