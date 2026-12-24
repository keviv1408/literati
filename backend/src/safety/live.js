'use strict';

const { isDeepStrictEqual } = require('node:util');
const { pendingRematchPlayers } = require('../game/pendingRematchStore');
const { liveGuestIds, renameGuest } = require('../sessions/guestSessionStore');
const { allowedName, blockersOf, canUseVoice, getPolicy, loadPolicies, runQuery, setBlocked } = require('./policy');
const { followBlocks, stopVoice } = require('./voiceLimits');

/** The lobby and the game server. They register here, so that safety code needs neither of them. */
const _servers = [];

/**
 * A server gives
 * - refresh(playerId, onlyTheirs): sends the rooms of this player again, to everyone there, or only to this player and
 *   then with the list of whom they blocked
 * - inUse(): the IDs of the players whose policy has to stay in memory
 * - roomsOf(playerId): [{ roomId, roomCode, players: [{ playerId, displayName, isGuest, agreed?, adult? }] }]
 * - suspend(playerId): ends the seats that this player's policy does not allow
 * - clean(playerId): takes the names and lines that a moderator removed off this player's seats
 * The last two act only on what the policy says, so they are safe to repeat. They answer false for a change that is not saved.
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
    // Also a removed name, for the same reason.
    const isShown = isDeepStrictEqual({ ...policy, blocked: null }, { ...old, blocked: null })
      && !(playerId === accountId && policy.removedNames.size > 0);
    if (!isShown) void showChanges(playerId).catch(_warnUnsaved);
  }
}

/** Takes this player out of their calls if they may not use voice. False when Daily did not confirm it. */
async function endVoice(playerId) {
  return canUseVoice(getPolicy(playerId)) || stopVoice(playerId);
}

async function _askServers(action, playerId) {
  const answers = await Promise.all(_servers.map((server) => server[action](playerId)));
  return answers.every(Boolean);
}

/** Ends every seat this player may not have. A bot plays a game's seat from then on. False when that is not saved. */
function endSeats(playerId) {
  return _askServers('suspend', playerId);
}

/** Brings names, lines and limits to everyone who sees this player. False when a game's change is not saved. */
function showChanges(playerId) {
  renameGuest(playerId, (displayName) => allowedName(playerId, displayName));
  const cleaned = _askServers('clean', playerId);
  // Without waiting for a save, because other players' screens need only the policy.
  refreshPlayer(playerId);
  return cleaned;
}

function _warnUnsaved(error) {
  console.error('[safety] Could not clean the seats of a player:', error.message);
}

/** After a policy changed without a moderator. In the background, because the player's request does not wait for it. */
async function enforcePolicy(playerId) {
  try {
    // Voice first, because a game that ends forgets its call.
    await Promise.all([endVoice(playerId), endSeats(playerId)]);
  } catch (error) {
    console.error('[safety] Could not end the seats of a player:', error.message);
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
  // Also without a change, because an ordinary load can have brought the restriction to memory first.
  void enforcePolicy(accountId);
  return () => unanswered === 0 && (_blocksOn.get(guestId)?.begun ?? 0) === begun;
}

module.exports = {
  register, refreshPlayer, refreshOwnView, holdPlayers, playersInUse, roomsOf, endVoice, endSeats, showChanges, enforcePolicy, saveBlock, mergeGuest,
};
