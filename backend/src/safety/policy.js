'use strict';

/**
 * What each player may do, in memory. A policy is
 * { playerId, ageGroup, rulesVersion, answeredAt, restrictions: { voice?, lines?, suspended? },
 *   removedNames: Set, removedLines: Set, removedLineTexts: Set, blocked: Set }
 * and a restriction is { id, expiresAt: number | null }. Times are Unix milliseconds.
 */

const { isDeepStrictEqual } = require('node:util');
const { generatedName, isGeneratedName } = require('./names');
const { RULES_VERSION, TEEN_ANSWER_MS } = require('./rules');
const { checkText, textKey } = require('./textRules');

const REQUEST_LIMIT_MS = 3000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};
const NAME_REFUSALS = {
  name_not_allowed: 'Choose one of the names we suggest.',
  text_refused: "You can't use that name. Try something else.",
};

/**
 * playerId → { version, policy, answer }. There is no policy until a load succeeds. `answer` is a guest's own;
 * an account's is only in the policy, so that it goes when a moderator clears the saved one.
 */
const _players = new Map();
let _lastVersion = 0;
// The version of everyone not in the map, so that a load running across a sweep starts over.
let _sweptVersion = 0;
// One map for each read that runs: playerId → { version, blocks }, the version it began with and what addMissingBlocks found since.
const _reads = new Set();
let _testDefault = null;

class SafetyUnavailableError extends Error {
  constructor(cause) {
    // Only the code, because the rest of a database error can hold a name.
    super("We couldn't check your account. Please try again.", { cause: cause && { code: cause.code } });
    this.name = 'SafetyUnavailableError';
    this.statusCode = 503;
    this.code = 'safety_unavailable';
  }
}

function _change(playerId, policy, answer) {
  _players.set(playerId, { version: ++_lastVersion, policy, answer });
}

function _versionOf(playerId) {
  return _players.get(playerId)?.version ?? _sweptVersion;
}

function _heldPolicy(playerId) {
  return _players.get(playerId)?.policy ?? (_testDefault && { ..._testDefault, playerId });
}

function _newestAnswer(given, held) {
  if (!given || !held) return given ?? held ?? null;
  return given.answeredAt > held.answeredAt ? given : held;
}

function _withAnswer(policy, answer) {
  const { ageGroup, rulesVersion, answeredAt } = answer ?? NOTHING_SAVED;
  return { ...policy, ageGroup, rulesVersion, answeredAt };
}

/** Null for no time, and for one that JavaScript cannot read, such as Postgres's "infinity". */
function _milliseconds(time) {
  return Date.parse(time) || null;
}

function _policyFrom(playerId, saved, answer) {
  return _withAnswer({
    playerId,
    // The longest one of a kind comes last, so it wins.
    restrictions: Object.fromEntries(saved.restrictions.map(({ id, kind, expiresAt }) => [kind, { id, expiresAt: _milliseconds(expiresAt) }])),
    removedNames: new Set(saved.removedNames),
    removedLines: new Set(saved.removedLines.map((line) => line.lineId)),
    removedLineTexts: new Set(saved.removedLines.map((line) => line.textKey)),
    blocked: new Set(saved.blocked),
  }, answer ?? { ...saved, answeredAt: _milliseconds(saved.answeredAt) });
}

async function _readPlayers(db, playerIds, signal) {
  const { data, error } = await db.rpc('player_safety', { p_player_ids: playerIds }).abortSignal(signal);
  if (error) throw error;
  return data;
}

/** `players` is [{ playerId, answer? }]. Only a guest has an answer to pass; an account's is in the database. */
async function loadPolicies(db, players) {
  if (_testDefault) return;
  // A bot's ID is not a UUID, and one of those would fail the whole call.
  let waiting = players.filter(({ playerId }) => UUID.test(playerId));
  const signal = AbortSignal.timeout(REQUEST_LIMIT_MS);
  try {
    while (waiting.length > 0) {
      const reads = new Map(waiting.map(({ playerId }) => [playerId, { version: _versionOf(playerId), blocks: [] }]));
      _reads.add(reads);
      let saved;
      try {
        saved = await _readPlayers(db, [...reads.keys()], signal);
      } finally {
        // Not in a later step than the changes below, or a block that comes between them is lost.
        _reads.delete(reads);
      }
      const changes = waiting.map(({ playerId, answer }) => {
        const { version, blocks } = reads.get(playerId);
        const held = _players.get(playerId);
        const own = saved[playerId].ageGroup ? null : _newestAnswer(answer, held?.answer);
        const policy = _policyFrom(playerId, { ...saved[playerId], blocked: [...saved[playerId].blocked, ...blocks] }, own);
        // Something else than memory has may be older, once the player changed or was loaded during this read.
        const isSettled = version === _versionOf(playerId) || isDeepStrictEqual([policy, own], [held?.policy, held?.answer]);
        return isSettled && [playerId, policy, own];
      });
      // Also without a difference, so that a read which began earlier cannot bring back an older state.
      for (const change of changes) if (change) _change(...change);
      waiting = waiting.filter((_player, i) => !changes[i]);
    }
  } catch (error) {
    console.error('[safety] Could not load policies:', error.code || error.name || 'no answer');
    throw new SafetyUnavailableError(error);
  }
}

/** The rows of one other safety request. A policy needs loadPolicies. */
async function runQuery(query) {
  const { data, error } = await query.abortSignal(AbortSignal.timeout(REQUEST_LIMIT_MS));
  if (!error) return data;
  console.error('[safety] Database request failed:', error.code || 'no answer');
  throw new SafetyUnavailableError(error);
}

function _isMissing({ playerId, answer }) {
  const policy = _heldPolicy(playerId);
  if (!policy) return true;
  // A finished game that came back after a restart loads its guests without their answers.
  return Boolean(answer) && !policy.ageGroup;
}

/** Like loadPolicies, but asks only for what memory does not hold. Returns false when that fails. */
async function loadMissingPolicies(db, players) {
  try {
    const missing = players.filter(_isMissing);
    if (missing.length > 0) await loadPolicies(db, missing);
    return true;
  } catch {
    // loadPolicies has logged it.
    return false;
  }
}

function getPolicy(playerId) {
  return _heldPolicy(playerId) ?? Object.freeze(_policyFrom(playerId, NOTHING_SAVED));
}

function setAnswer(playerId, answer) {
  const policy = _heldPolicy(playerId);
  _change(playerId, policy && _withAnswer(policy, answer), answer);
}

/** Changes what memory holds of this player. Also without a policy there, so that a read which runs now starts over. */
function _update(playerId, changesTo) {
  const policy = _heldPolicy(playerId);
  _change(playerId, policy && { ...policy, ...changesTo(policy) }, _players.get(playerId)?.answer);
}

function setBlocked(playerId, otherId, blocked) {
  _update(playerId, (policy) => {
    const others = new Set(policy.blocked);
    if (blocked) others.add(otherId);
    else others.delete(otherId);
    return { blocked: others };
  });
}

// The three below repeat what the database has just saved, so that it counts even when the next load fails.
function addRestriction(playerId, kind, expiresAt) {
  _update(playerId, ({ restrictions }) => {
    const held = restrictions[kind];
    const isLonger = !_isOn(held) || expiresAt === null || (held.expiresAt !== null && expiresAt > held.expiresAt);
    return isLonger ? { restrictions: { ...restrictions, [kind]: { id: null, expiresAt } } } : {};
  });
}

function addRemovedName(playerId, nameKey) {
  _update(playerId, ({ removedNames }) => ({ removedNames: new Set(removedNames).add(nameKey) }));
}

function addRemovedLine(playerId, { lineId, textKey: key }) {
  _update(playerId, ({ removedLines, removedLineTexts }) => ({
    removedLines: new Set(removedLines).add(lineId), removedLineTexts: new Set(removedLineTexts).add(key),
  }));
}

/** The players in memory who blocked this one. */
function blockersOf(playerId) {
  return [..._players].filter(([, { policy }]) => policy?.blocked.has(playerId)).map(([blockerId]) => blockerId);
}

/** Everyone who blocked this player, from the database, because memory can lack a block. Throws SafetyUnavailableError. */
async function loadBlockers(db, playerId) {
  if (_testDefault) return [];
  const rows = await runQuery(db.from('player_blocks').select('blocker_id').eq('blocked_id', playerId));
  return rows.map((row) => row.blocker_id);
}

/** Adds what loadBlockers found to the blockers in memory, and returns those who lacked it. */
function addMissingBlocks(blockerIds, blockedId) {
  const behind = [];
  for (const blockerId of blockerIds) {
    const policy = _players.get(blockerId)?.policy;
    if (!policy) {
      // Their first load may run now and have read too early. It is not started over, or many joins could hold it up.
      for (const reads of _reads) reads.get(blockerId)?.blocks.push(blockedId);
    } else if (!policy.blocked.has(blockedId)) {
      setBlocked(blockerId, blockedId, true);
      behind.push(blockerId);
    }
  }
  return behind;
}

function dropIdlePolicies(inUse) {
  _sweptVersion = ++_lastVersion;
  for (const playerId of _players.keys()) if (!inUse.has(playerId)) _players.delete(playerId);
}

// Asks for "not over", as seatRefusal does for a teen's answer, so that a bad date never lets a player in.
function _isOn(restriction) {
  return restriction !== undefined && (restriction.expiresAt === null || !(restriction.expiresAt <= Date.now()));
}

function _hasAgreed(policy) {
  return policy.rulesVersion >= RULES_VERSION;
}

function seatRefusal(policy) {
  if (_isOn(policy.restrictions.suspended)) return 'suspended';
  if (policy.ageGroup === 'under_13') return 'under_13';
  const outOfDate = policy.ageGroup === '13_to_17' && !(policy.answeredAt + TEEN_ANSWER_MS >= Date.now());
  return !policy.ageGroup || !_hasAgreed(policy) || outOfDate ? 'rules_required' : null;
}

function isAdult(policy) {
  return policy.ageGroup === 'adult' && _hasAgreed(policy);
}

function canUseVoice(policy) {
  return isAdult(policy) && !_isOn(policy.restrictions.suspended) && !_isOn(policy.restrictions.voice);
}

function canMakeLines(policy) {
  return isAdult(policy) && !_isOn(policy.restrictions.suspended) && !_isOn(policy.restrictions.lines);
}

/** Why this player may not save this name, as a reply that never names the word. */
function nameRefusal(displayName, { ageGroup, removedNames }) {
  let code = null;
  if (ageGroup === '13_to_17' && !isGeneratedName(displayName)) code = 'name_not_allowed';
  else if (removedNames.has(textKey(displayName)) || checkText(displayName)) code = 'text_refused';
  return code && { error: NAME_REFUSALS[code], code };
}

/** The name most viewers get. */
function publicName({ playerId, displayName }, policy) {
  // Not isAdult: a finished game keeps that its players agreed, but not their age.
  const mayType = _hasAgreed(policy) && !['under_13', '13_to_17'].includes(policy.ageGroup);
  const shown = (mayType || isGeneratedName(displayName)) && !nameRefusal(displayName, policy);
  return shown ? displayName : generatedName(playerId);
}

/** The name this player's seat or session may keep: the typed one, unless a moderator removed it. */
function allowedName(playerId, displayName) {
  const isRemoved = typeof displayName === 'string' && getPolicy(playerId).removedNames.has(textKey(displayName));
  return isRemoved ? generatedName(playerId) : displayName;
}

/** For tests only: the policy of every player nobody loaded, or null. Loads then leave the database alone. */
function _setTestDefault(policy) {
  _testDefault = policy;
}

module.exports = {
  loadPolicies,
  loadMissingPolicies,
  runQuery,
  getPolicy,
  setAnswer,
  setBlocked,
  addRestriction,
  addRemovedName,
  addRemovedLine,
  blockersOf,
  loadBlockers,
  addMissingBlocks,
  dropIdlePolicies,
  seatRefusal,
  isAdult,
  canUseVoice,
  canMakeLines,
  nameRefusal,
  publicName,
  allowedName,
  SafetyUnavailableError,
  _setTestDefault,
};
