'use strict';

const { randomUUID } = require('node:crypto');
const { validate: isUuid } = require('uuid');
const { clipUrl, removeClip } = require('../services/customTaunts');
const { accountNamePattern } = require('../sessions/accountProfile');
const { alertStatus } = require('./alerts');
const { endSeats, endVoice, showChanges } = require('./live');
const { generatedName } = require('./names');
const {
  SafetyUnavailableError, addRemovedLine, addRemovedName, addRestriction, getPolicy, loadPolicies, runQuery, setAnswer,
} = require('./policy');
const { playerIdFrom } = require('./records');
const { textKey } = require('./textRules');

const MAX_NOTE_LENGTH = 500;
const DAYS = [1, 7, 30, null];
const DAY_MS = 24 * 60 * 60 * 1000;
const SAVE_LIMIT_MS = 3000;
// Before each look at the log for a save without an answer. The database goes on with it after we stopped waiting.
const FIND_PAUSES_MS = [0, 500, 1000, 2000];
const FIND_LIMIT_MS = 5000;
// The page waits 30 seconds, and everything before the steps can take 22.
const STEP_LIMIT_MS = 7000;
// Postgres's own codes. Everything of the save is taken back then.
const SQLSTATE = /^[0-9A-Z]{5}$/;
const MAX_FOUND = 20;
// The most that Supabase returns for one request.
const MAX_ROWS = 1000;
// IDs travel in the address of a request.
const IDS_PER_REQUEST = 100;

/**
 * What every action does: `memory` repeats what the database saved, and the steps bring it to whoever is online.
 * A step acts on the policy, not on the action, so that trying it again never brings back what was lifted.
 */
const ACTIONS = {
  remove_name: { memory: (playerId, { nameKey }) => addRemovedName(playerId, nameKey), steps: ['players'] },
  remove_line: { memory: addRemovedLine, steps: ['players', 'clip'] },
  voice_off: { memory: (playerId, { expiresAt }) => _restrict(playerId, 'voice', expiresAt), steps: ['voice'] },
  lines_off: { memory: (playerId, { expiresAt }) => _restrict(playerId, 'lines', expiresAt), steps: ['players'] },
  // Voice first, because a game that ends forgets its call.
  suspend: { memory: (playerId, { expiresAt }) => _restrict(playerId, 'suspended', expiresAt), steps: ['voice', 'seat'] },
  // Only the load can tell what is left, because restrictions of one kind can overlap.
  lift: { memory: () => {}, steps: ['players'] },
  clear_age: { memory: (playerId) => setAnswer(playerId, null), steps: ['voice', 'seat', 'players'] },
  dismiss: { memory: () => {}, steps: [] },
};
const ACTION_NAMES = Object.keys(ACTIONS);
const TIMED_ACTIONS = ['voice_off', 'lines_off', 'suspend'];

function _restrict(playerId, kind, expiresAt) {
  addRestriction(playerId, kind, expiresAt && Date.parse(expiresAt));
}

/** Postgres takes no NUL and no half of an emoji. */
function _clean(text) {
  return text.replaceAll('\0', '').toWellFormed().trim();
}

function actionErrors({ playerId, action, note, reportIds, days, name, lineId, restrictionId }) {
  const errors = [];
  const noteLength = typeof note === 'string' ? [..._clean(note)].length : 0;
  if (!isUuid(playerId)) errors.push('playerId must be a UUID');
  if (!ACTION_NAMES.includes(action)) errors.push(`action must be one of: ${ACTION_NAMES.join(', ')}`);
  if (noteLength < 1 || noteLength > MAX_NOTE_LENGTH) errors.push(`note must have 1 to ${MAX_NOTE_LENGTH} characters`);
  if (reportIds != null && !(Array.isArray(reportIds) && reportIds.every(isUuid))) errors.push('reportIds must be a list of UUIDs');
  else if (action === 'dismiss' && !reportIds?.length) errors.push('reportIds must name at least one report');
  if (TIMED_ACTIONS.includes(action) && !DAYS.includes(days)) errors.push('days must be 1, 7, 30 or null');
  if (action === 'remove_name' && !(typeof name === 'string' && _clean(name))) errors.push('name must be a name');
  if (action === 'remove_line' && !isUuid(lineId)) errors.push('lineId must be a UUID');
  if (action === 'lift' && !isUuid(restrictionId)) errors.push('restrictionId must be a UUID');
  return errors;
}

/** The key of a line's text, from the first record that still has it. */
async function _lineKey(db, playerId, lineId) {
  const [saved, played, reported, removed] = await Promise.all([
    runQuery(db.from('user_avatar_taunts').select('text').eq('user_id', playerId).eq('audio_path', _clipPath(playerId, lineId))),
    runQuery(db.from('room_lines').select('text').eq('player_id', playerId).eq('line_id', lineId).limit(1)),
    runQuery(db.from('player_reports').select('evidence').eq('reported_id', playerId).eq('kind', 'line').eq('subject_key', lineId).limit(1)),
    runQuery(db.from('removed_lines').select('text_key').eq('user_id', playerId).eq('line_id', lineId)),
  ]);
  const text = saved[0]?.text ?? played[0]?.text ?? reported[0]?.evidence.line?.text;
  return text ? textKey(text) : removed[0]?.text_key;
}

/** What apply_moderation needs beyond the request, or null when this player has no such line. */
async function _optionsFor(db, playerId, { action, days, name, lineId, restrictionId }, profile) {
  if (TIMED_ACTIONS.includes(action)) return { expiresAt: days && new Date(Date.now() + days * DAY_MS).toISOString() };
  if (action === 'lift') return { restrictionId: restrictionId.toLowerCase() };
  if (action === 'remove_line') {
    const key = await _lineKey(db, playerId, lineId.toLowerCase());
    return key ? { lineId: lineId.toLowerCase(), textKey: key } : null;
  }
  if (action !== 'remove_name') return {};
  const nameKey = textKey(_clean(name));
  // The database always writes a name, so one that the moderator did not see is written again as it is.
  return { nameKey, defaultName: _hasOtherName(profile, nameKey) ? profile.display_name : generatedName(playerId) };
}

function _hasOtherName(profile, nameKey) {
  return Boolean(profile) && textKey(profile.display_name) !== nameKey;
}

/** Writing the name asks the player to confirm it. One who kept their name is asked only if they were before. */
async function _restoreSuggestion(db, playerId, { display_name: name, nickname_suggestion: suggestion }) {
  try {
    await runQuery(db.from('user_profiles').update({ nickname_suggestion: suggestion }).eq('id', playerId).eq('display_name', name));
  } catch {
    // runQuery has logged it. The player only has to confirm the name they have.
  }
}

function _refusalFor({ code }, action) {
  if (code === '42501') return 'not_moderator';
  if (code === 'P0002') return 'report_closed';
  if (code !== '22023') return null;
  if (action === 'lift') return 'restriction_inactive';
  return ['remove_line', 'clear_age'].includes(action) ? 'not_possible' : null;
}

/** False when the step failed or takes too long. A slow one goes on in the background. */
function _confirms(step) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, STEP_LIMIT_MS, false);
    async function _run() {
      try {
        resolve(await step());
      } catch (error) {
        console.error('[safety] A moderator action has not reached everyone:', error.message);
        resolve(false);
      } finally {
        clearTimeout(timer);
      }
    }
    void _run();
  });
}

function _clipPath(playerId, lineId) {
  return `${playerId}/${lineId}.wav`;
}

/**
 * Brings an action to everyone online. `isNew` is for one that memory just repeated, and `isSaved` is false when nobody
 * knows. Returns the steps that did not confirm.
 */
async function _bringLive(db, { action, playerId, lineId }, { isNew = false, isSaved = true } = {}) {
  const { steps } = ACTIONS[action];
  if (steps.length === 0) return [];
  let isLoaded = true;
  try {
    await loadPolicies(db, [{ playerId }]);
  } catch {
    // loadPolicies has logged it.
    isLoaded = false;
  }
  const run = {
    players: () => showChanges(playerId),
    voice: () => endVoice(playerId),
    seat: () => endSeats(playerId),
    clip: () => !(isSaved || getPolicy(playerId).removedLines.has(lineId)) || removeClip(_clipPath(playerId, lineId), db),
  };
  // An older action can be lifted by now, which only a load can tell. A removed line never comes back.
  const mayRun = (step) => isLoaded || isNew || step === 'clip';
  const confirmed = await Promise.all(steps.map((step) => mayRun(step) && _confirms(run[step])));
  return [...(isLoaded ? [] : ['policy']), ...steps.filter((_step, i) => !confirmed[i])];
}

/** The ID in the log of the request whose answer did not arrive. Undefined when it is not there, or nobody can tell. */
async function _findSaved(db, playerId, requestId) {
  const signal = AbortSignal.timeout(FIND_LIMIT_MS);
  for (const pause of FIND_PAUSES_MS) {
    if (signal.aborted) break;
    if (pause) await new Promise((resolve) => { setTimeout(resolve, pause); });
    const { data } = await db.from('moderator_log').select('id').eq('player_id', playerId).eq('detail->>requestId', requestId)
      .abortSignal(signal);
    if (data?.length > 0) return data[0].id;
  }
  return undefined;
}

/** Returns { logId } or { refusal }. Throws SafetyUnavailableError, also when nobody knows whether it is saved. */
async function _save(db, moderatorId, playerId, { action, note, reportIds }, options) {
  // Goes to the log with the options, and tells this request from an equal one.
  const requestId = randomUUID();
  const { data, error } = await db.rpc('apply_moderation', {
    p_moderator: moderatorId, p_player: playerId, p_action: action, p_note: _clean(note),
    p_options: { ...options, requestId, ...(reportIds && { reportIds: reportIds.map((id) => id.toLowerCase()) }) },
  }).abortSignal(AbortSignal.timeout(SAVE_LIMIT_MS));
  if (!error) return data;
  const refusal = _refusalFor(error, action);
  if (refusal) return { refusal };
  const logId = SQLSTATE.test(error.code) ? undefined : await _findSaved(db, playerId, requestId);
  if (logId) return { logId };
  // Only the code, because the rest can repeat the note.
  console.error('[safety] Could not save a moderator action:', error.code || 'no answer');
  throw new SafetyUnavailableError(error);
}

/**
 * Saves an action that actionErrors accepts, then brings it to everyone online: { logId, pending } or { refusal }.
 * Throws SafetyUnavailableError.
 */
async function act(db, moderatorId, request) {
  const { action } = request;
  const playerId = playerIdFrom(request.playerId);
  const [profile] = action === 'remove_name'
    ? await runQuery(db.from('user_profiles').select('display_name, nickname_suggestion').eq('id', playerId)) : [];
  const options = await _optionsFor(db, playerId, request, profile);
  if (!options) return { refusal: 'not_possible' };
  const entry = { action, playerId, lineId: options.lineId };
  let saved;
  try {
    saved = await _save(db, moderatorId, playerId, request, options);
  } catch (error) {
    // It can be saved all the same, and then the policy has it.
    await _bringLive(db, entry, { isSaved: false });
    throw error;
  }
  const { logId, refusal } = saved;
  // An earlier try can have closed the report without reaching anyone, because its answer was lost.
  if (refusal === 'report_closed') await _bringLive(db, entry, { isSaved: false });
  if (refusal) return { refusal };
  ACTIONS[action].memory(playerId, options);
  const [pending] = await Promise.all([
    _bringLive(db, entry, { isNew: true }),
    _hasOtherName(profile, options.nameKey) && _restoreSuggestion(db, playerId, profile),
  ]);
  return { logId, pending };
}

/** Runs the steps of a saved action again. Undefined for an unknown one. Throws SafetyUnavailableError. */
async function retry(db, logId) {
  const [entry] = await runQuery(db.from('moderator_log').select('action, player_id, detail').eq('id', logId));
  if (!entry) return undefined;
  const { action, player_id: playerId, detail } = entry;
  return { logId, pending: await _bringLive(db, { action, playerId, lineId: detail.lineId }) };
}

/** The rows of `query(some of these IDs)` for all of them. */
async function _forAll(ids, query) {
  const all = [...new Set(ids)];
  const parts = [];
  for (let i = 0; i < all.length; i += IDS_PER_REQUEST) parts.push(all.slice(i, i + IDS_PER_REQUEST));
  return (await Promise.all(parts.map(query))).flat();
}

/** The newest name of each of these players that a room recorded. */
async function _namesInRooms(db, ids) {
  let missing = ids;
  const newest = new Map();
  while (missing.length > 0) {
    const rows = await runQuery(db.from('room_players').select('player_id, display_name, is_guest').in('player_id', missing)
      .order('last_seen_at', { ascending: false }).limit(MAX_ROWS));
    for (const row of rows) if (!newest.has(row.player_id)) newest.set(row.player_id, row);
    // The rows of a few players can fill a whole reply.
    missing = rows.length === MAX_ROWS ? missing.filter((id) => !newest.has(id)) : [];
  }
  return [...newest.values()];
}

/** playerId → { name, isGuest: false }, only for those who have an account now. */
async function _accountsOf(db, ids) {
  const rows = await _forAll(ids, (part) => runQuery(db.from('user_profiles').select('id, display_name').in('id', part)));
  return new Map(rows.map((row) => [row.id, { name: row.display_name, isGuest: false }]));
}

/** playerId → { name, isGuest }, without the players that no account and no room knows. */
async function _namesOf(db, ids) {
  const names = await _accountsOf(db, ids);
  const others = await _forAll([...ids].filter((id) => !names.has(id)), (part) => _namesInRooms(db, part));
  for (const row of others) names.set(row.player_id, { name: row.display_name, isGuest: row.is_guest });
  return names;
}

const REPORT_COLUMNS = 'id, reporter_id, reporter_is_guest, reported_id, reported_is_guest, kind, reason, note, room_id, room_code, '
  + 'evidence, status, created_at, closed_at';

function _voiceKey(roomId, playerId, joinedAt) {
  return `${roomId} ${playerId} ${Date.parse(joinedAt)}`;
}

/** When whoever was still in the call at the time of these reports left it. */
async function _leavingTimes(db, rows) {
  const rooms = rows.filter(({ evidence }) => evidence.voice?.some(({ leftAt }) => !leftAt)).map((row) => row.room_id);
  const sessions = await _forAll(rooms, (part) =>
    runQuery(db.from('room_voice_sessions').select('room_id, player_id, joined_at, left_at').in('room_id', part)));
  return new Map(sessions.map((row) => [_voiceKey(row.room_id, row.player_id, row.joined_at), row.left_at]));
}

/** Gives { toReport(row), personOf(playerId, name, isGuest) }, the latter with what to say when no record has a name. */
async function _readerOf(db, rows) {
  const ids = rows.flatMap((row) => [
    row.reported_id, row.reporter_id, ...(row.evidence.voice ?? []).map((session) => session.playerId),
  ]).filter(Boolean);
  const [names, leftAt] = await Promise.all([_namesOf(db, ids), _leavingTimes(db, rows)]);
  const personOf = (playerId, name, isGuest) => ({ playerId, name, isGuest, ...names.get(playerId) });

  function _toSession(row, session) {
    const playerId = session.isReporter ? row.reporter_id : session.playerId;
    return {
      ...session,
      name: names.get(playerId)?.name ?? null,
      leftAt: session.leftAt ?? leftAt.get(_voiceKey(row.room_id, playerId, session.joinedAt)) ?? null,
    };
  }

  function toReport(row) {
    const { voice, ...evidence } = row.evidence;
    return {
      id: row.id, kind: row.kind, reason: row.reason, note: row.note, roomCode: row.room_code,
      createdAt: row.created_at, status: row.status, closedAt: row.closed_at,
      reporter: row.reporter_id && personOf(row.reporter_id, generatedName(row.reporter_id), row.reporter_is_guest),
      evidence: { ...evidence, ...(voice && { voice: voice.map((session) => _toSession(row, session)) }) },
    };
  }

  return { toReport, personOf };
}

/** Everyone with an open report and how the alert emails do. Throws SafetyUnavailableError. */
async function openReports(db) {
  const [alerts, rows] = await Promise.all([
    alertStatus(db),
    runQuery(db.from('player_reports').select(REPORT_COLUMNS).eq('status', 'open').order('created_at').limit(MAX_ROWS)),
  ]);
  const { toReport, personOf } = await _readerOf(db, rows);
  const players = [...Map.groupBy(rows, (row) => row.reported_id)].map(([playerId, theirs]) => {
    const newest = theirs.at(-1);
    return { ...personOf(playerId, newest.evidence.name, newest.reported_is_guest), reports: theirs.map(toReport) };
  });
  return { alerts, players };
}

/** Every line of this player that a record still has the text of, those saved now first. */
function _linesOf(db, playerId, { saved, played, reports, removed }) {
  const removedIds = new Set(removed.map((row) => row.line_id));
  const lines = new Map();
  const add = (lineId, text, avatarId, outcome, state) => {
    if (lines.has(lineId)) return;
    const isRemoved = removedIds.has(lineId);
    lines.set(lineId, {
      lineId, text, avatarId, outcome, state: isRemoved ? 'removed' : state, audioUrl: isRemoved ? null : clipUrl(playerId, lineId, db),
    });
  };
  for (const row of saved) {
    const [, lineId] = /\/([^/]+)\.wav$/.exec(row.audio_path) ?? [];
    if (lineId) add(lineId, row.text, row.avatar_id, row.outcome, 'live');
  }
  for (const row of played) add(row.line_id, row.text, row.avatar_id, row.outcome, 'retired');
  for (const { evidence: { line } } of reports) if (line) add(line.lineId, line.text, line.avatarId, line.outcome, 'retired');
  return [...lines.values()];
}

/** A removed name as the player typed it, or null when no room has it anymore. */
function _typedName(seats, nameKey) {
  return seats.find((row) => textKey(row.display_name) === nameKey)?.display_name ?? null;
}

/** Everything about one player, or null for an ID that no record knows. Throws SafetyUnavailableError. */
async function caseOf(db, playerId) {
  const _rows = (table, columns, column = 'player_id') => db.from(table).select(columns).eq(column, playerId);
  const _newest = (query, column) => runQuery(query.order(column, { ascending: false }).limit(MAX_ROWS));
  const [[profile], seats, reports, restrictions, log, saved, played, removed] = await Promise.all([
    runQuery(_rows('user_profiles', 'display_name, age_group', 'id')),
    _newest(_rows('room_players', 'room_code, display_name, is_guest, last_seen_at'), 'last_seen_at'),
    _newest(_rows('player_reports', REPORT_COLUMNS, 'reported_id'), 'created_at'),
    _newest(_rows('player_restrictions', 'id, kind, name_key, expires_at, created_at').is('lifted_at', null), 'created_at'),
    _newest(_rows('moderator_log', 'id, moderator_id, action, note, detail, created_at'), 'created_at'),
    runQuery(_rows('user_avatar_taunts', 'text, avatar_id, outcome, audio_path', 'user_id')),
    _newest(_rows('room_lines', 'line_id, text, avatar_id, outcome'), 'recorded_at'),
    runQuery(_rows('removed_lines', 'line_id', 'user_id')),
  ]);
  if (!profile && [seats, reports, restrictions, log].every((rows) => rows.length === 0)) return null;
  const [{ toReport }, moderators] = await Promise.all([_readerOf(db, reports), _accountsOf(db, log.map((row) => row.moderator_id))]);
  const newestUse = [...Map.groupBy(seats, (row) => row.display_name).values()].map(([row]) => row);
  return {
    playerId,
    name: profile?.display_name ?? seats[0]?.display_name ?? reports[0]?.evidence.name ?? generatedName(playerId),
    isGuest: !profile && (seats[0]?.is_guest ?? reports[0]?.reported_is_guest ?? true),
    ageGroup: profile?.age_group ?? null,
    names: newestUse.map((row) => ({ name: row.display_name, roomCode: row.room_code, lastSeenAt: row.last_seen_at })),
    lines: _linesOf(db, playerId, { saved, played, reports, removed }),
    reports: reports.map(toReport),
    restrictions: restrictions.filter((row) => !(Date.parse(row.expires_at) <= Date.now())).map((row) => ({
      id: row.id, kind: row.kind, nameKey: row.name_key, name: _typedName(seats, row.name_key), expiresAt: row.expires_at, createdAt: row.created_at,
    })),
    log: log.map((row) => ({
      logId: row.id, action: row.action, note: row.note, createdAt: row.created_at,
      moderator: moderators.get(row.moderator_id)?.name ?? null, expiresAt: row.detail.expiresAt ?? null,
    })),
  };
}

/** Everyone who has this name, or had it in a room, whatever its case. Each comes with the name of now. */
async function playersNamed(db, typedName) {
  const name = _clean(typedName);
  const pattern = accountNamePattern(name);
  // A name with a * cannot be a pattern, so there its case counts.
  const _named = (query) => (pattern ? query.ilike('display_name', pattern) : query.eq('display_name', name));
  const [accounts, seats] = await Promise.all([
    runQuery(_named(db.from('user_profiles').select('id')).limit(MAX_FOUND)),
    runQuery(_named(db.from('room_players').select('player_id')).order('last_seen_at', { ascending: false }).limit(MAX_ROWS)),
  ]);
  const ids = [...new Set([...accounts.map((row) => row.id), ...seats.map((row) => row.player_id)])].slice(0, MAX_FOUND);
  const names = await _namesOf(db, ids);
  return ids.map((playerId) => ({ playerId, ...names.get(playerId) }));
}

/** The player with this ID in a list, or an empty one. */
async function playersWithId(db, playerId) {
  const found = await caseOf(db, playerId);
  return found ? [{ playerId, name: found.name, isGuest: found.isGuest }] : [];
}

module.exports = { actionErrors, act, retry, openReports, caseOf, playersNamed, playersWithId };
