'use strict';

const { validate: isUuid } = require('uuid');
const { clipUrl } = require('../services/customTaunts');
const { SafetyUnavailableError, getPolicy, loadMissingPolicies, runQuery } = require('./policy');
const { accountNamed, playerIdFrom, sharedRooms } = require('./records');
const { textKey } = require('./textRules');
const { isLineAllowed } = require('./views');

const KINDS = ['name', 'line', 'voice', 'other'];
const REASONS = ['harassment', 'hate', 'threats', 'sexual', 'personal_info', 'other'];
const MAX_NOTE_LENGTH = 500;
const SAVE_LIMIT_MS = 3000;

function reportErrors({ kind, reason, note }) {
  const errors = [];
  if (!KINDS.includes(kind)) errors.push(`kind must be one of: ${KINDS.join(', ')}`);
  if (!REASONS.includes(reason)) errors.push(`reason must be one of: ${REASONS.join(', ')}`);
  if (note != null && typeof note !== 'string') errors.push('note must be a string');
  else if (note && [...note].length > MAX_NOTE_LENGTH) errors.push(`note must be at most ${MAX_NOTE_LENGTH} characters`);
  return errors;
}

/** The newest room with this code that the two shared: { playerId, isGuest, name, roomId, roomCode }, with the typed name. */
async function _inSharedRoom(db, actorId, { playerId, roomCode }) {
  const otherId = playerIdFrom(playerId);
  if (!otherId || otherId === actorId || typeof roomCode !== 'string') return undefined;
  const rooms = await sharedRooms(db, actorId, otherId);
  const room = rooms.find((shared) => shared.roomCode === roomCode.toUpperCase());
  return room && { ...room, playerId: otherId };
}

/** The same for the name on a public profile, which belongs to no room. */
async function _onProfile(db, actorId, username) {
  const account = await accountNamed(db, username);
  if (!account || account.playerId === actorId) return undefined;
  return { playerId: account.playerId, isGuest: false, name: account.displayName, roomId: null, roomCode: null };
}

function _linesIn(db, { roomId, playerId }) {
  return db.from('room_lines').select('line_id, text, avatar_id, outcome').eq('room_id', roomId).eq('player_id', playerId)
    .order('recorded_at', { ascending: false }).order('line_id');
}

async function _lineEvidence(db, target, lineId) {
  if (!isUuid(lineId)) return undefined;
  const [line] = await runQuery(_linesIn(db, target).eq('line_id', lineId.toLowerCase()).limit(1));
  return line && {
    lineId: line.line_id, text: line.text, avatarId: line.avatar_id, outcome: line.outcome,
    audioUrl: clipUrl(target.playerId, line.line_id, db),
  };
}

async function _voiceEvidence(db, { roomId }, reporterId) {
  const sessions = await runQuery(db.from('room_voice_sessions').select('player_id, joined_at, left_at').eq('room_id', roomId).order('joined_at'));
  return sessions.map(({ player_id: playerId, joined_at: joinedAt, left_at: leftAt }) => ({
    // Deleting an account takes its ID off the reports it sent, but not out of their evidence.
    ...(playerId === reporterId ? { isReporter: true } : { playerId }), joinedAt, leftAt,
  }));
}

/** Saves a report from buildReport. Of two at once, the database keeps one. Throws SafetyUnavailableError. */
async function saveReport(db, report) {
  const { error } = await db.rpc('submit_player_report', { p_report: report }).abortSignal(AbortSignal.timeout(SAVE_LIMIT_MS));
  if (!error) return;
  // Only the code, because the rest can repeat the whole report.
  console.error('[safety] Could not save a report:', error.code);
  throw new SafetyUnavailableError(error);
}

async function _isOpen(db, { reporterId, reportedId, kind, subjectKey }) {
  const open = await runQuery(db.from('player_reports').select('id').eq('reporter_id', reporterId).eq('reported_id', reportedId)
    .eq('kind', kind).eq('subject_key', subjectKey).eq('status', 'open').limit(1));
  return open.length > 0;
}

/**
 * { report, isRepeat } for saveReport, or { refusal }: 'not_shared' or 'line_unknown'. A repeat is open already, so it
 * needs no save. Throws SafetyUnavailableError.
 */
async function buildReport(db, { reporterId, reporterIsGuest }, { playerId, username, roomCode, kind, reason, note, lineId }) {
  let target;
  if (playerId !== undefined) target = await _inSharedRoom(db, reporterId, { playerId, roomCode });
  else if (kind === 'name') target = await _onProfile(db, reporterId, username);
  if (!target) return { refusal: 'not_shared' };

  const evidence = { name: target.name };
  let subjectKey = target.roomId;
  if (kind === 'name') {
    subjectKey = textKey(target.name);
  } else if (kind === 'line') {
    evidence.line = await _lineEvidence(db, target, lineId);
    if (!evidence.line) return { refusal: 'line_unknown' };
    subjectKey = evidence.line.lineId;
  } else if (kind === 'voice') {
    evidence.voice = await _voiceEvidence(db, target, reporterId);
  }
  const report = {
    reporterId, reporterIsGuest, reportedId: target.playerId, reportedIsGuest: target.isGuest, kind, reason,
    // Postgres takes no NUL and no half of an emoji, which a phone can leave at the end of a long note.
    note: note?.replaceAll('\0', '').toWellFormed().trim() || null,
    roomId: target.roomId, roomCode: target.roomCode, subjectKey, evidence,
  };
  return { report, isRepeat: await _isOpen(db, report) };
}

/** The lines this player can report from that room, newest first, or null when the two did not share it. */
async function reportableLines(db, actorId, { playerId, roomCode }) {
  const target = await _inSharedRoom(db, actorId, { playerId, roomCode });
  if (!target) return null;
  const rows = await runQuery(_linesIn(db, target));
  // Last, so that memory still holds the policy when the lines are checked.
  if (!await loadMissingPolicies(db, [{ playerId: target.playerId }])) throw new SafetyUnavailableError();
  const policy = getPolicy(target.playerId);
  const allowed = rows.filter(({ line_id: lineId, text }) =>
    isLineAllowed({ text, audioUrl: clipUrl(target.playerId, lineId, db) }, policy));
  // A rematch records the same line again. It keeps the place of its newest game.
  return [...new Map(allowed.map(({ line_id: lineId, text }) => [lineId, { lineId, text }])).values()];
}

module.exports = { reportErrors, buildReport, saveReport, reportableLines };
