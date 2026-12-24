'use strict';

const { validate: isUuid } = require('uuid');
const { accountNamePattern } = require('../sessions/accountProfile');
const { playersInUse, roomsOf } = require('./live');
const { dropIdlePolicies, runQuery } = require('./policy');
const { namesFor } = require('./views');

const RETRY_WAITS_MS = [1000, 5000];
const SHARED_FOR_MS = 30 * 24 * 60 * 60 * 1000;
// The most that Supabase returns for one request.
const MAX_ROWS = 1000;
// Their IDs travel in the address of one request.
const RECENT_ROOMS = 100;
const PURGE_EVERY_MS = 24 * 60 * 60 * 1000;
const PURGE_LIMIT_MS = 60_000;

/**
 * Saves who was in a room, in the background: play never waits for it, and it never fails.
 * `players` is [{ playerId, displayName, isGuest }].
 */
function recordRoomPlayers(db, { roomId, roomCode }, players) {
  const people = players.map(({ playerId, displayName, isGuest }) => ({ playerId, displayName, isGuest }));
  if (people.length === 0) return;
  async function _try([wait, ...laterWaits]) {
    try {
      const { error } = await db.rpc('record_room_players', { p_room_id: roomId, p_room_code: roomCode, p_players: people })
        .abortSignal(AbortSignal.timeout(10_000));
      if (error) throw error;
    } catch (error) {
      if (wait === undefined) return console.warn(`[safety] Could not record who was in room ${roomCode}:`, error.code || error.name || 'no answer');
      setTimeout(() => _try(laterWaits), wait).unref?.();
    }
  }
  void _try(RETRY_WAITS_MS);
}

function _seatsNow(playerId) {
  const lastSeenAt = new Date().toISOString();
  return roomsOf(playerId).flatMap(({ roomId, roomCode, players }) =>
    players.map((player) => ({ ...player, roomId, roomCode, lastSeenAt })));
}

/** Newest first. */
async function _savedSeats(db, column, values, limit = MAX_ROWS) {
  const since = new Date(Date.now() - SHARED_FOR_MS).toISOString();
  const rows = await runQuery(db.from('room_players').select('room_id, room_code, player_id, is_guest, display_name, last_seen_at')
    .in(column, values).gte('last_seen_at', since).order('last_seen_at', { ascending: false }).limit(limit));
  return rows.map((row) => ({
    roomId: row.room_id, roomCode: row.room_code, playerId: row.player_id, isGuest: row.is_guest,
    displayName: row.display_name, lastSeenAt: row.last_seen_at,
  }));
}

function _firstOfEach(seats, key) {
  const first = new Map();
  for (const seat of seats) if (!first.has(seat[key])) first.set(seat[key], seat);
  return [...first.values()];
}

/** The newest seat of `otherId` in every room the two shared. */
async function _sharedSeats(db, playerId, otherId) {
  const [own, theirs] = await Promise.all([playerId, otherId].map((id) => _savedSeats(db, 'player_id', [id])));
  const ownRooms = new Set(own.map(({ roomId }) => roomId));
  const now = _seatsNow(playerId).filter((seat) => seat.playerId === otherId);
  return _firstOfEach([...now, ...theirs.filter(({ roomId }) => ownRooms.has(roomId))], 'roomId');
}

/** Newest first. `name` is what the other player typed, so nobody gets it without namesFor. */
async function sharedRooms(db, playerId, otherId) {
  const seats = await _sharedSeats(db, playerId, otherId);
  return seats.map(({ roomId, roomCode, displayName, isGuest, lastSeenAt }) => ({ roomId, roomCode, name: displayName, isGuest, lastSeenAt }));
}

/** One seat for each person this player shared a room with, newest first. */
async function recentPlayers(db, playerId) {
  const own = await _savedSeats(db, 'player_id', [playerId], RECENT_ROOMS);
  const rooms = [...new Set(own.map(({ roomId }) => roomId))];
  const saved = rooms.length > 0 ? await _savedSeats(db, 'room_id', rooms) : [];
  return _firstOfEach([..._seatsNow(playerId), ...saved].filter((seat) => seat.playerId !== playerId), 'playerId');
}

/** The ID in the form that memory and the database use, or null for anything but a player's ID. */
function playerIdFrom(value) {
  return isUuid(value) ? value.toLowerCase() : null;
}

/** The one account with this name, as { playerId, displayName, isGuest }. The name is the typed one. */
async function accountNamed(db, username) {
  const pattern = typeof username === 'string' && accountNamePattern(username);
  if (!pattern) return undefined;
  const found = await runQuery(db.from('user_profiles').select('id, display_name').ilike('display_name', pattern).limit(2));
  return found.length === 1 ? { playerId: found[0].id, displayName: found[0].display_name, isGuest: false } : undefined;
}

/**
 * The player that `actorId` means: { playerId, isGuest, name }, with the name the actor sees. Null for a player ID they
 * never shared a room with, for a username that is not exactly one account, and for the actor.
 */
async function resolveTarget(db, actorId, { playerId, username }) {
  let target;
  if (playerId === undefined) {
    target = await accountNamed(db, username);
  } else {
    const otherId = playerIdFrom(playerId);
    if (otherId && otherId !== actorId) [target] = await _sharedSeats(db, actorId, otherId);
  }
  if (!target || target.playerId === actorId) return null;
  const names = await namesFor(db, actorId, [target]);
  return { playerId: target.playerId, isGuest: target.isGuest, name: names.get(target.playerId) };
}

let _purgedAt = -Infinity;

/** Drops the policies nobody needs from memory, and once a day deletes what is past its date. Never fails. */
async function cleanUpSafety(db) {
  dropIdlePolicies(playersInUse());
  const now = Date.now();
  if (now - _purgedAt < PURGE_EVERY_MS) return;
  try {
    const { error } = await db.rpc('purge_player_safety').abortSignal(AbortSignal.timeout(PURGE_LIMIT_MS));
    if (error) throw error;
    // Only now, so that the next sweep tries a failed one again.
    _purgedAt = now;
  } catch (error) {
    console.error('[safety] Could not delete old records:', error.message);
  }
}

module.exports = { recordRoomPlayers, sharedRooms, recentPlayers, playerIdFrom, accountNamed, resolveTarget, cleanUpSafety };
