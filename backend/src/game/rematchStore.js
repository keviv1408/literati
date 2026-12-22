'use strict';

const { randomUUID } = require('node:crypto');

/**
 * Rematch vote store — in-memory per-room rematch state.
 *
 * After a game completes the server initiates a rematch vote window.
 * Bots automatically cast yes votes; human players may vote yes or no.
 * When yes-vote count reaches a strict majority of total players the
 * host can start the next game. If the timeout expires or a majority-no is
 * reached before that, the vote is declined.
 *
 * Majority threshold: Math.floor(totalPlayerCount 2) + 1
 * e.g. 6 players → majority = 4
 * 8 players → majority = 5
 */

/** Milliseconds players have to cast a rematch vote before room dissolution. */
const REMATCH_VOTE_TIMEOUT_MS = 3 * 60_000;

/**
 * @typedef {Object} RematchState
 * @property {Map<string, boolean>} votes playerId → true (yes) / false (no)
 * @property {Array<Object>} players full player roster from the finished game
 * @property {number} totalCount total player count (bots + humans)
 * @property {number} humanCount human-only player count
 * @property {number} majority yes-votes needed to trigger rematch
 * @property {ReturnType<typeof setTimeout>|null} timer auto-decline timer handle
 * @property {string|null} roomId Supabase room UUID (for game creation)
 * @property {string|null} variant card-removal variant (for game creation)
 * @property {number|null} playerCount total seat count 6|8 (for game creation)
 */

/**
 * @typedef {Object} RematchGameConfig
 * @property {string} roomId Supabase room UUID
 * @property {string} variant card-removal variant
 * @property {number} playerCount total seat count
 * @property {Array<Object>} players player roster with teamId / seatIndex preserved
 */

/** @type {Map<string, RematchState>} roomCode → RematchState */
const _rematchState = new Map();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Initialise a rematch vote for a room once the game completes.
 * Bot players are automatically assigned a 'yes' vote.
 * Returns the initial vote summary.
 *
 * @param {string} roomCode
 * @param {Array} players Array of player objects from the finished GameState
 * @param {Function} onTimeout Called (with roomCode) when the vote window expires
 * @param {{roomId?: string, variant?: string, playerCount?: number}} [gameConfig]
 * Optional game metadata preserved for rematch room creation.
 * If omitted the config fields default to null (backward-compatible — older tests
 * that call initRematch without a fourth argument continue to work).
 * @returns {ReturnType<typeof getVoteSummary>}
 */
function initRematch(roomCode, players, onTimeout, gameConfig = {}) {
  // Clear any existing state (e.g. from a previous vote that was never cleaned up)
  clearRematch(roomCode);

  const code = roomCode.toUpperCase();
  const totalCount = players.length;
  const humanPlayers = players.filter((p) => !p.isBot);
  const humanCount   = humanPlayers.length;

  // Strict majority of ALL players (bots count — their auto-yes votes matter)
  const majority = Math.floor(totalCount / 2) + 1;

  const votes = new Map(Object.entries(gameConfig.approvedVotes ?? {}));

  // Auto-cast yes votes for bots
  for (const p of players) {
    if (p.isBot) votes.set(p.playerId, true);
  }

  const expiresAt = gameConfig.expiresAt ?? Date.now() + REMATCH_VOTE_TIMEOUT_MS;
  const timer = gameConfig.approvedVotes ? null : setTimeout(() => {
    _rematchState.delete(code);
    onTimeout(code);
  }, Math.max(0, expiresAt - Date.now()));

  _rematchState.set(code, {
    hostPlayerId: gameConfig.hostPlayerId,
    roundId: gameConfig.roundId ?? randomUUID(),
    expiresAt,
    votes,
    players,
    totalCount,
    humanCount,
    majority,
    timer,
    // game metadata preserved so we can recreate the game with the
    // same teams and seat assignments when the rematch is accepted.
    roomId:      gameConfig.roomId      ?? null,
    variant:     gameConfig.variant     ?? null,
    playerCount: gameConfig.playerCount ?? null,
    botDifficulty: gameConfig.botDifficulty,
  });

  return getVoteSummary(code);
}

/**
 * Record a vote for a player. Only human (non-bot) players may call this;
 * bot votes are set at init time and are immutable.
 *
 * Returns the updated vote summary or null if the room has no active vote.
 *
 * @param {string} roomCode
 * @param {string} playerId
 * @param {boolean} vote true = yes, false = no
 * @returns {ReturnType<typeof getVoteSummary>|null}
 */
function castVote(roomCode, playerId, vote) {
  const code  = roomCode.toUpperCase();
  const state = _rematchState.get(code);
  if (!state || (state.timer && Date.now() >= state.expiresAt)) return null;
  if (!state.timer) return getVoteSummary(code);

  // Validate the player is in this game
  const player = state.players.find((p) => p.playerId === playerId);
  if (!player) return null;

  // Bots' votes are fixed — human clients cannot override them
  if (player.isBot) return getVoteSummary(code);

  state.votes.set(playerId, vote);
  const summary = getVoteSummary(code);
  if (summary.majorityReached) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  return summary;
}

/**
 * Compute and return the current vote tally for a room.
 * Returns null if no active vote exists.
 *
 * @param {string} roomCode
 * @returns {{
 * yesCount: number,
 * noCount: number,
 * totalCount: number,
 * humanCount: number,
 * majority: number,
 * majorityReached: boolean,
 * majorityDeclined: boolean,
 * votes: Record<string, boolean>,
 * playerVotes: Array<{ playerId: string, displayName: string, isBot: boolean, vote: boolean|null }>
 * }|null}
 */
function getVoteSummary(roomCode) {
  const code  = roomCode.toUpperCase();
  const state = _rematchState.get(code);
  if (!state) return null;

  let yesCount = 0;
  let noCount  = 0;

  for (const [, vote] of state.votes) {
    if (vote) yesCount++;
    else       noCount++;
  }

  // Build per-player vote visibility (for broadcast)
  const playerVotes = state.players.map((p) => {
    const vote = state.votes.has(p.playerId) ? state.votes.get(p.playerId) : null;
    return {
      playerId:    p.playerId,
      displayName: p.displayName,
      isBot:       p.isBot,
      vote,
    };
  });

  const anyHumanYes     = state.players.some((p) => !p.isBot && state.votes.get(p.playerId) === true);
  const humansUndecided = state.players.filter((p) => !p.isBot && !state.votes.has(p.playerId)).length;
  // Bot auto-yes votes alone never start a rematch; once every human has voted without a yes it is over.
  const majorityReached = yesCount >= state.majority && (anyHumanYes || state.humanCount === 0);

  // Early decline: remaining unvoted players can never push yes to majority
  const votedCount     = yesCount + noCount;
  const remainingVotes = state.totalCount - votedCount;
  const majorityDeclined = !majorityReached
    && (yesCount + remainingVotes < state.majority || humansUndecided === 0);

  return {
    hostPlayerId:     state.hostPlayerId,
    roundId:          state.roundId,
    expiresAt:        state.expiresAt,
    yesCount,
    noCount,
    totalCount:       state.totalCount,
    humanCount:       state.humanCount,
    majority:         state.majority,
    majorityReached,
    majorityDeclined,
    votes:            Object.fromEntries(state.votes),
    playerVotes,
  };
}

/** Let another player start the approved rematch; returns the updated summary. */
function setRematchHost(roomCode, playerId) {
  const state = _rematchState.get(roomCode.toUpperCase());
  if (!state) return null;
  state.hostPlayerId = playerId;
  return getVoteSummary(roomCode);
}

/**
 * Return the game configuration stored at vote-init time.
 * Used by to recreate the game with the same teams and seat order
 * when the rematch is accepted.
 *
 * Returns null if no active vote exists for the room or if the config was not
 * provided at init time (backward-compatible with callers that omit gameConfig).
 *
 * @param {string} roomCode
 * @returns {RematchGameConfig|null}
 */
function getRematchGameConfig(roomCode) {
  const code  = roomCode.toUpperCase();
  const state = _rematchState.get(code);
  if (!state) return null;

  return {
    roomId:      state.roomId,
    variant:     state.variant,
    playerCount: state.playerCount,
    botDifficulty: state.botDifficulty,
    // Return a shallow copy of the players array so callers cannot mutate the store.
    players:     [...state.players],
  };
}

/**
 * Check whether an active rematch vote exists for a room.
 * @param {string} roomCode
 * @returns {boolean}
 */
function hasRematch(roomCode) {
  return _rematchState.has(roomCode.toUpperCase());
}

/**
 * Cancel and remove the rematch state for a room (call after rematch triggers
 * or is declined so the timer is properly cleared).
 * @param {string} roomCode
 */
function clearRematch(roomCode) {
  const code  = roomCode.toUpperCase();
  const state = _rematchState.get(code);
  if (state?.timer) clearTimeout(state.timer);
  _rematchState.delete(code);
}

// ---------------------------------------------------------------------------
// Test helper — resets all state between tests
// ---------------------------------------------------------------------------

function _clearAll() {
  for (const state of _rematchState.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  _rematchState.clear();
}

module.exports = {
  initRematch,
  castVote,
  getVoteSummary,
  setRematchHost,
  getRematchGameConfig,
  hasRematch,
  clearRematch,
  REMATCH_VOTE_TIMEOUT_MS,
  _clearAll,
};
