'use strict';

const { randomUUID } = require('node:crypto');
const { getGame } = require('../game/gameStore');
const { REMATCH_VOTE_TIMEOUT_MS } = require('../game/rematchStore');
const { withRoomVoiceColumn } = require('./roomVoiceColumn');
const _startingRooms = new Set();
const _pendingReleases = new Map();
const START_CLAIM_TTL_MS = 60_000;

function isRoomHost(room, playerId) {
  if (typeof playerId !== 'string' || playerId === '') return false;
  return playerId === room.host_user_id || playerId === room.host_guest_id;
}

// host_user_id has a foreign key to users, so a guest id must never land there.
function hostColumns(playerId, isGuest) {
  return isGuest
    ? { host_user_id: null, host_guest_id: playerId }
    : { host_user_id: playerId, host_guest_id: null };
}

function storedHostId(room) {
  return room.host_user_id || room.host_guest_id || null;
}

async function _cancelWaitingRoom(db, code, hostColumn, hostId) {
  const { data, error } = await db.from('rooms').update({ status: 'cancelled' })
    .eq('code', code).eq('is_matchmaking', false)
    .in('status', ['waiting', 'cancelled']).eq(hostColumn, hostId).select('code').maybeSingle();
  if (error) throw error;
  if (data) _forgetRelease(code);
  return Boolean(data);
}

async function _claimRoomStart(db, code, previousStatus, guardColumn, guardValue, changes = {}) {
  const generation = randomUUID();
  try {
    const { data, error } = await withRoomVoiceColumn(includeVoice => {
      let query = db.from('rooms').update({ ...changes, status: 'starting', game_start_id: generation }).eq('code', code).eq('status', previousStatus);
      if (previousStatus === 'waiting') query = query.eq('is_matchmaking', false);
      if (guardColumn) query = query.eq(guardColumn, guardValue);
      return query.select(includeVoice ? 'code, memory_hints_enabled, voice_enabled' : 'code, memory_hints_enabled').maybeSingle();
    });
    if (error) throw error;
    if (data) _forgetRelease(code);
    return data && { ...data, game_start_id: generation };
  } catch (err) {
    // A lost response can leave our write committed; the room lock keeps other deals out during recovery.
    if (getGame(code)?.status !== 'active') await _releaseFailedStart(db, code, generation, previousStatus);
    throw err;
  }
}

async function readRoomWithStartRecovery(db, readRoom, signal) {
  const result = await readRoom();
  signal?.throwIfAborted();
  if (result.error || result.data?.status !== 'starting') return result;

  let query = db.from('rooms')
    .select('id,status,updated_at,game_start_id,game_generation,game_state,is_matchmaking,legacy_public_code')
    .eq('id', result.data.id);
  if (signal) query = query.abortSignal(signal);
  const { data: claim, error } = await query.maybeSingle();
  signal?.throwIfAborted();
  if (error) throw error;
  if (claim?.status !== 'starting') return readRoom();
  const age = Date.now() - Date.parse(claim.updated_at);
  if (!claim.game_start_id || !(age >= START_CLAIM_TTL_MS)) return result;

  await settleStartClaim(db, claim);
  return readRoom();
}

async function settleStartClaim(db, claim) {
  const sameDeal = claim.game_generation === claim.game_start_id;
  const state = claim.game_state;
  const changes = { status: claim.is_matchmaking || claim.legacy_public_code ? 'cancelled' : 'waiting', game_start_id: null };
  if (sameDeal && state?.status === 'active') changes.status = 'in_progress';
  if (state?.status === 'completed') {
    changes.status = 'completed';
    if (!sameDeal) {
      changes.game_state = { ...state, rematchWindow: {
        ...state.rematchWindow, roundId: state.rematchWindow?.roundId ?? randomUUID(), expiresAt: Date.now() + REMATCH_VOTE_TIMEOUT_MS,
      } };
    }
  }
  // A late deal or a newer claim can win between the read and the release.
  const { error } = await db.from('rooms').update(changes)
    .eq('id', claim.id).eq('status', 'starting').eq('game_start_id', claim.game_start_id);
  if (error) throw error;
}

function _forgetRelease(code) {
  clearTimeout(_pendingReleases.get(code)?.timer);
  _pendingReleases.delete(code);
}

async function _restoreStartingRoom({ db, code, generation, previousStatus }) {
  const query = db.from('rooms').update({ status: previousStatus, game_start_id: null })
    .eq('code', code).eq('status', 'starting').eq('game_start_id', generation);
  const { error } = await query;
  if (error) throw error;
}

function _scheduleRelease(release, delay) {
  const { code } = release;
  release.timer = setTimeout(async () => {
    if (_pendingReleases.get(code) !== release) return;
    if (getGame(code)?.status === 'active') {
      _forgetRelease(code);
      return;
    }
    if (!_startingRooms.has(code)) {
      _startingRooms.add(code);
      try {
        await _restoreStartingRoom(release);
        _forgetRelease(code);
        return;
      } catch (err) {
        console.error('[rooms/start] Could not retry starting room release:', code, err);
      } finally {
        _startingRooms.delete(code);
      }
    }
    if (_pendingReleases.get(code) === release) _scheduleRelease(release, Math.min(delay * 2, 30_000));
  }, delay);
  release.timer.unref?.();
}

async function _releaseFailedStart(db, code, generation, previousStatus = 'waiting') {
  const release = { db, code, generation, previousStatus };
  try {
    await _restoreStartingRoom(release);
    _forgetRelease(code);
  } catch (err) {
    console.error('[rooms/start] Could not release starting room:', code, err);
    _forgetRelease(code);
    _pendingReleases.set(code, release);
    _scheduleRelease(release, 1000);
  }
}

module.exports = { settleStartClaim, readRoomWithStartRecovery, _startingRooms, _releaseFailedStart, _claimRoomStart, _cancelWaitingRoom, isRoomHost, hostColumns, storedHostId };
