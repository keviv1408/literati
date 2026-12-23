'use strict';

const { isDeepStrictEqual } = require('node:util');
const { pendingRematchPlayers } = require('../game/pendingRematchStore');
const { liveGuestIds } = require('../sessions/guestSessionStore');
const { blockersOf, getPolicy, loadPolicies, runQuery, setBlocked } = require('./policy');
const { followBlocks } = require('./voiceLimits');

/** The lobby and the game server. They register here, so that safety code needs neither of them. */
const _servers = [];

/**
 * A server gives
 * - refresh(playerId, onlyTheirs): sends the rooms of this player again, to everyone there, or only to this player and
 *   then with the list of whom they blocked
 * - inUse(): the IDs of the players whose policy has to stay in memory
 * - roomsOf(playerId): [{ roomId, roomCode, players: [{ playerId, displayName, isGuest, agreed?, adult? }] }]
 */
function register(server) {
  _servers.push(server);
}

/** After a change that others can see, such as a new answer or a removed name. */
function refreshPlayer(playerId) {
  for (const server of _servers) server.refresh(playerId, false);
}

/** After this player blocked or unblocked `otherIds`. Nobody else gets a frame, because it would tell the blocked player. */
function refreshOwnView(playerId, otherIds) {
  for (const server of _servers) server.refresh(playerId, true);
  followBlocks(playerId, otherIds);
}

const _waiting = new Set();

/** Counts these players as in use until the returned function runs, for whoever waits before their seat is in memory. */
function holdPlayers(playerIds) {
  // An entry of its own, so that two tabs of one player do not release each other.
  const held = { playerIds };
  _waiting.add(held);
  return () => _waiting.delete(held);
}

/** Everyone whose policy has to stay in memory. */
function playersInUse() {
  return new Set([
    ..._servers.flatMap((server) => [...server.inUse()]),
    ...[..._waiting].flatMap(({ playerIds }) => playerIds),
    ...pendingRematchPlayers(),
    ...liveGuestIds(),
  ]);
}

function roomsOf(playerId) {
  return _servers.flatMap((server) => server.roomsOf(playerId));
}

/**
 * After a merge into this account: loads it and these blockers of its guest, and sends the rooms of whoever changed again.
 * Throws SafetyUnavailableError.
 */
async function _reloadMerged(db, accountId, blockerIds) {
  const before = new Map([accountId, ...blockerIds].map((playerId) => [playerId, getPolicy(playerId)]));
  await loadPolicies(db, [...before.keys()].map((playerId) => ({ playerId })));
  const nearAccount = roomsOf(accountId).flatMap(({ players }) => players.map(({ playerId }) => playerId));
  for (const [playerId, old] of before) {
    const policy = getPolicy(playerId);
    // Also what did not change, because an ordinary load can have brought a merged block to memory without a frame.
    const merged = policy.blocked.intersection(new Set(playerId === accountId ? nearAccount : [accountId]));
    const changed = policy.blocked.symmetricDifference(old.blocked).union(merged);
    if (changed.size > 0) refreshOwnView(playerId, changed);
    if (!isDeepStrictEqual({ ...policy, blocked: null }, { ...old, blocked: null })) refreshPlayer(playerId);
  }
}

// blockedId → how many blocks on them began since the server started, and how many of those have no answer yet.
const _blocksOn = new Map();

async function _countedBlock(query, blockedId) {
  const blocks = _blocksOn.get(blockedId) ?? { begun: 0, unanswered: 0 };
  _blocksOn.set(blockedId, blocks);
  blocks.begun++;
  blocks.unanswered++;
  try {
    await runQuery(query);
  } finally {
    blocks.unanswered--;
  }
}

/** Saves a block or an unblock with `query` and sends it to the blocker. Throws SafetyUnavailableError when it is not saved. */
async function saveBlock(db, query, { blockerId, blockedId, blocked }) {
  const before = getPolicy(blockerId).blocked;
  await (blocked ? _countedBlock(query, blockedId) : runQuery(query));
  // Before the load, so that a merge in the meantime finds this blocker.
  setBlocked(blockerId, blockedId, blocked);
  try {
    // A merge can have added or kept a block on the account of a guest.
    await loadPolicies(db, [{ playerId: blockerId }]);
  } catch {
    // loadPolicies has logged it, and memory has the change itself.
  }
  refreshOwnView(blockerId, getPolicy(blockerId).blocked.symmetricDifference(before).add(blockedId));
}

/**
 * Gives an account the blocks and restrictions of its guest. Safe to repeat. Throws SafetyUnavailableError.
 * Returns a check, which is false once a block on the guest may have missed this merge.
 */
async function mergeGuest(db, guestId, accountId) {
  const { begun = 0, unanswered = 0 } = _blocksOn.get(guestId) ?? {};
  await runQuery(db.rpc('merge_guest_safety', { p_guest_id: guestId, p_account_id: accountId }));
  // Whoever blocked the guest may be at a table now. Only the database knows if they unblocked the account since.
  await _reloadMerged(db, accountId, blockersOf(guestId));
  return () => unanswered === 0 && (_blocksOn.get(guestId)?.begun ?? 0) === begun;
}

module.exports = { register, refreshPlayer, refreshOwnView, holdPlayers, playersInUse, roomsOf, saveBlock, mergeGuest };
