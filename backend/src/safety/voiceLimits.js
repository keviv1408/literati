'use strict';

const { validate: isUuid } = require('uuid');
const { getSupabaseClient } = require('../db/supabase');
const { allGames, getGame } = require('../game/gameStore');
const { ejectPlayers, limitSession, sessionsIn } = require('../lib/daily');
const { SafetyUnavailableError, canUseVoice, getPolicy, loadMissingPolicies, loadPolicies, runQuery } = require('./policy');

// The longest that a token can still start a call after it was issued.
const TOKEN_START_MS = 80_000;
// A player's voice minutes of a whole month end sooner, so nobody can still be in a call after this.
const LONGEST_CALL_MS = 4 * 60 * 60 * 1000;
// Before each new try of a change that Daily did not take.
const RETRY_PAUSES_MS = [1_000, 3_000, 10_000];

/** Whoever can be in the call. A seat that a bot plays counts, because its player's call can still run. */
function _accountsIn(players) {
  return players.filter(({ playerId, isGuest }) => isGuest === false && isUuid(playerId)).map(({ playerId }) => playerId);
}

function _callsOf(playerId) {
  return allGames().filter(({ voiceRoomKey, players }) => voiceRoomKey && _accountsIn(players).includes(playerId));
}

/** Only the message, because the rest of a Daily error can hold player IDs. */
function _warn(what, { message, upstreamStatus = '' }) {
  console.warn(`[safety] ${what}:`, message, upstreamStatus);
}

/** Whom this player must not hear, because one of the two blocked the other. */
function silencedFor(playerId, players) {
  const { blocked } = getPolicy(playerId);
  return _accountsIn(players).filter((otherId) =>
    otherId !== playerId && (blocked.has(otherId) || getPolicy(otherId).blocked.has(playerId)));
}

/** Loads whoever of the call is not in memory. Returns false when that fails. */
function _loadBlocks(db, players) {
  return loadMissingPolicies(db, _accountsIn(players).map((playerId) => ({ playerId })));
}

/** Loads what silencedFor and canUseVoice need for this player. Throws SafetyUnavailableError. */
async function loadCall(db, playerId, players) {
  await loadPolicies(db, [{ playerId }]);
  if (!await _loadBlocks(db, players)) throw new SafetyUnavailableError();
}

// Room key and player ID → { voiceRoomKey, isChanged, joined, joinedAt, told, wake }, for whoever Daily still has to be told about.
// `joined` is their last session, until Daily lists it. An earlier one has left, because Daily keeps one for each player.
// `joinedAt` is when that one began, also after it was listed. `told` has the sessions with the limits of now.
const _queues = new Map();

const _queueKey = (voiceRoomKey, playerId) => `${voiceRoomKey} ${playerId}`;

/** Resolves after this time, or with true as soon as `queue.wake` is called. */
function _pause(queue, ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
    queue.wake = () => resolve(true);
  });
}

/** One request for each session of this player that lacks the limits of now. Returns false when one failed. */
async function _sendLimits({ voiceRoomKey, players }, playerId, queue) {
  try {
    // A map from half of the blocks would let a blocked player be heard again.
    if (!await _loadBlocks(getSupabaseClient(), players)) return false;
    const listed = (await sessionsIn(voiceRoomKey)).filter(({ userId }) => userId === playerId).map(({ id }) => id);
    if (listed.includes(queue.joined)) queue.joined = null;
    const silencedIds = silencedFor(playerId, players);
    const sessions = [...listed, queue.joined].filter((sessionId) => sessionId && !queue.told.has(sessionId));
    const sent = sessions.map(async (sessionId) => {
      try {
        await limitSession(voiceRoomKey, sessionId, silencedIds);
        // Daily may not have known one that it did not list.
        if (listed.includes(sessionId)) queue.told.add(sessionId);
        return true;
      } catch (error) {
        _warn('Could not change who hears whom', error);
        return false;
      }
    });
    return (await Promise.all(sent)).every(Boolean);
  } catch (error) {
    _warn('Could not see who is in a call', error);
    return false;
  }
}

/** Works until Daily has this player's limits, and then ends the queue. Never fails. */
async function _work(gs, playerId, queue) {
  let retries = 0;
  // One round at a time, or an older map could arrive last and stay.
  for (;;) {
    if (queue.isChanged) {
      queue.isChanged = false;
      queue.told.clear();
      retries = 0;
    }
    const isSent = await _sendLimits(gs, playerId, queue);
    if (queue.isChanged) continue;
    if (isSent && !queue.joined) break;
    if (retries === RETRY_PAUSES_MS.length) {
      if (!isSent) console.warn('[safety] Gave up on changing whom a player hears');
      break;
    }
    retries = await _pause(queue, RETRY_PAUSES_MS[retries]) ? 0 : retries + 1;
  }
  _queues.delete(_queueKey(gs.voiceRoomKey, playerId));
}

/**
 * Sends these players of a game whom they may hear now, in the background and each on their own, so that nobody waits for
 * another one's session. `joined` is { sessionId, joinedAt } of the first one, when they just joined.
 */
function applyVoiceLimits(gs, playerIds, joined) {
  const { voiceRoomKey } = gs;
  for (const [i, playerId] of playerIds.entries()) {
    const key = _queueKey(voiceRoomKey, playerId);
    const running = _queues.get(key);
    const queue = running ?? { voiceRoomKey, joined: null, joinedAt: 0, told: new Set(), wake: () => {} };
    queue.isChanged = true;
    // The event of an earlier session can come after that of the last one.
    if (joined && i === 0 && joined.joinedAt >= queue.joinedAt) [queue.joined, queue.joinedAt] = [joined.sessionId, joined.joinedAt];
    if (running) continue;
    _queues.set(key, queue);
    void _work(gs, playerId, queue);
  }
  for (const queue of _queues.values()) if (queue.voiceRoomKey === voiceRoomKey) queue.wake();
}

/** Brings a block or an unblock between this player and the others to the calls they share, in the background. */
function followBlocks(playerId, otherIds) {
  const others = new Set(otherIds);
  for (const gs of _callsOf(playerId)) {
    const changed = _accountsIn(gs.players).filter((otherId) => others.has(otherId));
    if (changed.length > 0) applyVoiceLimits(gs, [playerId, ...changed]);
  }
}

// Room key and player ID → { voiceRoomKey, playerId, since }, for every eject that Daily has not confirmed, because the
// game that knew the call can be gone before the next try.
const _ejects = new Map();

function _dropOldEjects() {
  const oldest = Date.now() - LONGEST_CALL_MS;
  for (const [key, { since }] of _ejects) if (since <= oldest) _ejects.delete(key);
}

function _unconfirmedCalls(playerId) {
  _dropOldEjects();
  return [..._ejects.values()].filter((eject) => eject.playerId === playerId).map(({ voiceRoomKey }) => voiceRoomKey);
}

async function _eject(voiceRoomKey, playerId) {
  const key = _queueKey(voiceRoomKey, playerId);
  _dropOldEjects();
  // Before the answer, so that a new try in the meantime does not take this one for done.
  _ejects.set(key, { voiceRoomKey, playerId, since: Date.now() });
  try {
    await ejectPlayers(voiceRoomKey, [playerId]);
    _ejects.delete(key);
    return true;
  } catch (error) {
    _warn('Could not take a player out of voice', error);
    return false;
  }
}

/** For a try that failed, which can have worked all the same. Returns false when Daily does not say. */
async function _hasLeft(voiceRoomKey, playerId) {
  try {
    const sessions = await sessionsIn(voiceRoomKey);
    if (sessions.some(({ userId }) => userId === playerId)) return false;
    _ejects.delete(_queueKey(voiceRoomKey, playerId));
    return true;
  } catch (error) {
    _warn('Could not see who is in a call', error);
    return false;
  }
}

/**
 * Takes a player out of their calls, also out of one that an earlier try left them in. Load the policy that refuses them
 * voice first, or they can come back. Never throws. Returns false when they can still be in one.
 */
async function stopVoice(playerId) {
  const calls = _callsOf(playerId).map(({ voiceRoomKey }) => voiceRoomKey);
  const _ejectAll = () => Promise.all([...new Set([...calls, ..._unconfirmedCalls(playerId)])]
    .map(async (voiceRoomKey) => await _eject(voiceRoomKey, playerId) || _hasLeft(voiceRoomKey, playerId)));
  setTimeout(() => {
    // They can have got voice back since.
    if (!canUseVoice(getPolicy(playerId))) void _ejectAll();
  }, TOKEN_START_MS).unref();
  return (await _ejectAll()).every(Boolean);
}

/** Undefined for a room that is not ours, because calls of other servers reach this one too. */
async function _roomIdOf(db, roomName) {
  const [roomCode] = roomName.split('-');
  const game = getGame(roomCode);
  if (game) return game.roomId;
  const [room] = await runQuery(db.from('rooms').select('id').eq('code', roomCode));
  return room?.id;
}

async function _recordVisit(db, roomId, { playerId, sessionId, joinedAt, leftAt }) {
  try {
    await runQuery(db.from('room_voice_sessions').upsert({
      session_id: sessionId, room_id: roomId, player_id: playerId, joined_at: new Date(joinedAt).toISOString(),
      ...(leftAt && { left_at: new Date(leftAt).toISOString() }),
      // The joined event can come twice, or after the player left.
    }, { onConflict: 'session_id', ignoreDuplicates: !leftAt }));
  } catch (error) {
    _warn('Could not record who was in voice', error);
  }
}

/** Never fails. Times are Unix milliseconds. */
async function onVoiceJoined({ roomName, playerId, sessionId, joinedAt }) {
  try {
    const db = getSupabaseClient();
    const roomId = await _roomIdOf(db, roomName);
    if (!roomId) return;
    void _recordVisit(db, roomId, { playerId, sessionId, joinedAt });
    const gs = _callsOf(playerId).find(({ voiceRoomKey }) => voiceRoomKey === roomName);
    const players = gs?.players ?? [];
    // loadPolicies logs a failure.
    const isLoaded = await loadCall(db, playerId, players).then(() => true, () => false);
    if (isLoaded && !canUseVoice(getPolicy(playerId))) await _eject(roomName, playerId);
    else if (gs) {
      const others = isLoaded ? silencedFor(playerId, players) : _accountsIn(players);
      applyVoiceLimits(gs, [playerId, ...others], { sessionId, joinedAt });
    }
  } catch (error) {
    _warn('Could not check who joined voice', error);
  }
}

/** As onVoiceJoined. */
async function onVoiceLeft({ roomName, ...visit }) {
  const queue = _queues.get(_queueKey(roomName, visit.playerId));
  if (queue?.joined === visit.sessionId) queue.joined = null;
  try {
    const db = getSupabaseClient();
    const roomId = await _roomIdOf(db, roomName);
    if (roomId) await _recordVisit(db, roomId, visit);
  } catch (error) {
    _warn('Could not record who left voice', error);
  }
}

/** For tests only. */
function _clearEjects() {
  _ejects.clear();
}

module.exports = { silencedFor, loadCall, applyVoiceLimits, followBlocks, stopVoice, onVoiceJoined, onVoiceLeft, _clearEjects };
