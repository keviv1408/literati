'use strict';

/**
 * Game WebSocket server — /ws/game/<ROOMCODE>
 *
 * Handles all real-time game events: asking cards, declaring half-suits,
 * bot turn processing, and broadcasting state updates.
 *
 * Connection URL format:
 * ws(s)://host/ws/game/<ROOMCODE>?token=<bearer>[&updates=delta-v1]
 *
 * ── Client → Server messages ──────────────────────────────────────────────
 * { type: 'ask_card', targetPlayerId: string, cardId: string,
 * batchCardIds?: string[] }
 * { type: 'declare_suit', halfSuitId: string, assignment: { [cardId]: playerId } }
 * { type: 'rematch_vote', vote: boolean } — cast after game_over
 * { type: 'rematch_initiate', roundId: string } — host confirms the approved ballot
 * { type: 'partial_selection', flow: 'ask'|'declare', halfSuitId?: string,
 * cardId?: string, assignment?: { [cardId]: playerId }, moveCount?: number }
 * — fire-and-forget: active player reports wizard progress so the server
 * can complete the action deterministically on turn timer expiry.
 * Without a flow it clears the selection (the player cancelled).
 * { type: 'declare_selecting', halfSuitId: string|null, moveCount?: number }
 * — fire-and-forget: active player sends the suit they chose
 * in Step 1 of DeclareModal (suit picker). PRIVATE — stored server-side
 * but NEVER broadcast to other players. halfSuitId === null clears the
 * stored selection when the player presses "Back" or dismisses the modal.
 * Both replace the player's one private draft for the turn. A message
 * whose moveCount is not the game's current moveCount is ignored.
 * Legacy declare_progress messages are ignored.
 *
 * ── Card-request privacy guarantee ────────────────────────────────────────
 * The "in-progress selection" phase (player picks a card and selects a
 * target opponent in the AskCardModal) is LOCAL to the active player's
 * browser. The server NEVER learns about partial selections.
 *
 * Only the final `ask_card` message is processed. The server guarantees:
 * • Validation errors (NOT_YOUR_TURN, ALREADY_HELD, SAME_TEAM, …) are
 * returned ONLY to the sending WebSocket connection — never broadcast.
 * • Unrecognised message types (e.g. any "preview" message) are rejected
 * with UNKNOWN_TYPE ONLY to the sender.
 * • Valid asks publish the result and public state changes to players.
 * • `hand_update` is sent ONLY to the two players whose hands changed.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * ── Server → Client (targeted) ────────────────────────────────────────────
 * { type: 'game_init', roomCode, variant, playerCount, myPlayerId,
 * myHand: string[], players: [...], gameState: {...} }
 * { type: 'hand_update', hand: string[] } — sent after hand changes
 * { type: 'blocked_players', blockedPlayerIds: string[] } - sent when this player's blocks change,
 * and replaces the list from game_init
 * { type: 'error', message, code }
 *
 * ── Server → Room (broadcast) ─────────────────────────────────────────────
 * { type: 'game_state', state: { status, currentTurnPlayerId, scores,
 * lastMove, declaredSuits, winner } }
 * { type: 'game_players', players: [...] }
 * With updates=delta-v1, the full init is followed by { type: 'game_delta', state?, players? }.
 * Compact clients count down from expiresAt and receive no periodic timer frames.
 * { type: 'ask_result', askerId, targetId, cardId, success, newTurnPlayerId }
 * { type: 'declaration_result', declarerId, halfSuitId, correct, winningTeam,
 * newTurnPlayerId, assignment }
 * { type: 'game_over', winner: 1|2|null, tiebreakerWinner, scores }
 * { type: 'rematch_vote_update', yesCount, noCount, totalCount, humanCount,
 * roundId, hostPlayerId, expiresAt, majority, majorityReached, majorityDeclined,
 * votes, playerVotes }
 * { type: 'rematch_starting', roomCode }
 * — host started a new game with the same teams/seats; clients
 * should clear post-game state and render the incoming game_init.
 * { type: 'rematch_declined', reason: 'timeout'|'majority_no'|'room_unavailable' }
 * { type: 'room_dissolved', reason: 'timeout'|'majority_no' }
 * — broadcast shortly after rematch_declined; signals that the room has been
 * permanently closed and clients should stop attempting reconnections.
 * { type: 'bot_takeover', playerId: string,
 * partialState: { halfSuitId?: string, cardId?: string } | null }
 * — broadcast when a human player's turn timer expires; includes any
 * partial wizard state they reported via `partial_selection` messages.
 * { type: 'declaration_activity', declarerId: string, active: boolean }
 * — sent when a player starts or cancels a declaration.
 *
 * ── Disconnect / reconnect timer events ───────────────────────────────────
 * { type: 'player_disconnected', playerId: string }
 * — broadcast to all OTHER connected clients when a player loses their
 * WebSocket connection. Triggers the concurrent timer sequence.
 * { type: 'player_reconnected', playerId: string }
 * — broadcast to all OTHER connected clients when a previously-disconnected
 * player successfully re-establishes their WebSocket connection and
 * cancels the running reconnect window.
 * { type: 'reconnect_timer', playerId: string,
 * durationMs: number, expiresAt: number }
 * — broadcast to ALL when the reconnect window starts. Clients
 * use expiresAt to render a countdown indicator for the absent player.
 * { type: 'reconnect_tick', playerId: string,
 * remainingMs: number, expiresAt: number }
 * — broadcast every TIMER_TICK_INTERVAL_MS (5 s) during the reconnect window
 * so clients can resync their countdown without relying solely on local
 * clock drift correction.
 * { type: 'reconnect_expired', playerId: string }
 * — broadcast to ALL when the reconnect window closes without the
 * player returning. The bot now holds the seat permanently.
 * { type: 'seat_reclaimed', playerId: string, displayName: string }
 * — broadcast to ALL when the original human player reconnects AFTER the
 * reconnect window expired and regains control of their seat at the next
 * turn boundary.
 *
 * ── Seat reclaim — targeted to the reconnecting player ──────────
 * { type: 'reclaim_queued', playerId: string }
 * — sent ONLY to the original player who reconnected after permanent bot
 * assignment. Tells them they are queued for the next turn boundary.
 * ──────────────────────────────────────────────────────────────────────────
 * { type: 'turn_timer_tick', playerId: string,
 * remainingMs: number, expiresAt: number }
 * — broadcast every TIMER_TICK_INTERVAL_MS (5 s) during an active human
 * turn timer so clients can resync their turn-countdown display.
 */

const { getPublicSeatNames } = require('../sessions/accountProfile');
const { resolveSocketIdentity } = require('../sessions/socketIdentity');
const { readForSocket, withReadSignal } = require('../ws/socketRead');
const { attachSocketRoute } = require('../ws/socketRoute');
const {
  enableCompactUpdates, sendFrame, sendJson, broadcastToGame, broadcastToViews, broadcastStateUpdate,
  sendStateUpdate, sendGameInit,
} = require('./gameBroadcast');
const url = require('url');
const GAME_SOCKET_PATH = /^\/ws\/game\/([A-Za-z0-9]{6})$/;
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { validate: isUuid } = require('uuid');

const rateLimiter = require('../ws/rateLimiter');
const { getAskTiming } = require('./askTiming');
const { chooseBotAskContinuation } = require('./botAskBatch');
const { fillWithBots } = require('./botFiller');
const { closeWithNotice, rejectSpectatorConnection } = require('../ws/closeWs');
const { checkpointRecoveredGame, gameGeneration } = require('./gameJournal');
const { isRewardAvatar, validateGameAvatars, rematchPreferences, deliverGuestReceipts } = require('../services/rewards');
const { loadGameTaunts } = require('../services/customTaunts');
const { getSupabaseClient } = require('../db/supabase');
const { settleStartClaim, readRoomWithStartRecovery, _startingRooms, _claimRoomStart, _releaseFailedStart, hostColumns } = require('../rooms/roomHost');
const { clearRoom: clearBlocklistRoom } = require('../rooms/roomBlocklist');
const live = require('../safety/live');
const { allowedName, getPolicy, isAdult, loadPolicies, seatRefusal } = require('../safety/policy');
const { recordRoomPlayers } = require('../safety/records');
const { closeRefused, newSeatRefusal, returningSeatRefusal } = require('../safety/requireSeat');
const { RULES_VERSION } = require('../safety/rules');
const { viewFor, withAllowedLines } = require('../safety/views');
const {
  setGame,
  deleteGame,
  getGame,
  allGames,
  hasGame,
  registerConnection,
  removeConnection,
  getRoomConnections,
  getConnection,
} = require('./gameStore');
const {
  EVERYONE_LEFT,
  LAST_PLAYER_LEFT,
  BOT_TURN_DELAY_MS,
  MIN_BOT_DELAY_MS,
  MAX_BOT_DELAY_MS,
  createGameState,
  persistGameState,
  restoreGameState,
  finishedSeats,
  describeLastMove,
  renameSeats,
  readGameSnapshot,
  GAME_SNAPSHOT_FIELDS,
  findPlayerSeat,
  cardHalfSuit,
  getPlayerTeam,
  getTeamPlayers,
  getCardCount,
  getHand,
  isHalfSuitDeclared,
} = require('./gameState');
const { buildHalfSuitMap } = require('./halfSuits');
const {
  validateAsk,
  applyAsk,
  validateDeclaration,
  applyDeclaration,
  applyForcedFailedDeclaration,
  getEligibleNextTurnPlayers,
  _resolveValidTurn,
} = require('./gameEngine');
const {
  decideBotMove,
  chooseBotTurnRecipient,
  completeBotFromPartial,
  updateKnowledgeAfterAsk,
  updateKnowledgeAfterDeclaration,
  updateTeamIntentAfterAsk,
  updateTeamIntentAfterDeclaration,
} = require('./botLogic');
const {
  setPartialSelection,
  getPartialSelection,
  clearPartialSelection,
  clearRoomPartialSelections,
  _partialSelections,
} = require('./partialSelectionStore');
const {
  initRematch,
  REMATCH_VOTE_TIMEOUT_MS,
  castVote,
  getVoteSummary,
  setRematchHost,
  getRematchGameConfig,
  hasRematch,
  clearRematch,
} = require('./rematchStore');
const {
  clearPendingRematch: clearPendingRematchSettings,
} = require('./pendingRematchStore');
const {
  addToReclaimQueue,
  removeFromReclaimQueue,
  isInReclaimQueue,
  clearRoom: clearDisconnectRoom,
} = require('./disconnectStore');
const timerService = require('./timerService');

// ---------------------------------------------------------------------------
// Turn timer configuration
// ---------------------------------------------------------------------------

/** Time a human player has to act before the server auto-moves for them (ms) */
const HUMAN_TURN_TIMEOUT_MS = 60_000;

/**
 * Time the declaring team has to choose which teammate takes the next turn
 * after a correct declaration (AC 28).
 *
 * Starts when a human player makes a correct declaration and there are
 * multiple eligible teammates (with cards) on their team.
 * On expiry the server auto-selects a random eligible player.
 */
const POST_DECLARATION_TURN_SELECTION_MS = 30_000;

/**
 * Extended timeout for the declaration phase (Step 2 of DeclareModal).
 * When the active player enters Step 2 (card-assignment form), the server
 * extends the turn timer from HUMAN_TURN_TIMEOUT_MS to this value and
 * broadcasts a `declaration_timer` event visible only to the declarant.
 * The new timer still calls `executeTimedOutTurn` on expiry.
 *
 * 60-second declaration phase countdown with 10-second warning.
 */
const DECLARATION_PHASE_TIMEOUT_MS = 120_000;

/**
 * How long the server waits after broadcasting `bot_takeover` for a
 * declaration before auto-submitting the completed assignment.
 *
 * 30-second server-side countdown timer shown to ALL
 * clients so they can display a "bot is declaring" progress bar.
 * The assignment is pre-computed immediately on takeover; the timer is purely
 * cosmetic from a logic perspective but must fire authoritatively server-side.
 */
const BOT_DECLARATION_TAKEOVER_MS = 30_000;

/**
 * Window after disconnect for a player to reconnect before the server treats
 * them as permanently gone. Runs concurrently with the turn timer when the
 * disconnected player holds the active turn.
 */
const RECONNECT_WINDOW_MS = 180_000;

/** A dropped seat waits this long before the disconnect flow, so a quick reconnect finds it untouched. */
const SEAT_HOLD_MS = 45_000;

/**
 * How often tick events are emitted for both the turn timer and the reconnect
 * window. Clients use tick events to keep their countdown UI accurate without
 * having to drift-correct the initial expiresAt value on their own.
 */
const TIMER_TICK_INTERVAL_MS = 5_000;

/** Clients treat a socket that stays silent past a few heartbeats as dead. */
const HEARTBEAT_INTERVAL_MS = 15_000;

/** @param {import('ws').WebSocketServer} wss */
function _broadcastHeartbeat(wss) {
  const frame = JSON.stringify({ type: 'heartbeat' });
  for (const ws of wss.clients) sendFrame(ws, frame);
}

/** Rejoin window for the legacy lobby gathering. */
const REMATCH_GATHER_TIMEOUT_MS = 30_000;

/**
 * Active rematch-gathering countdowns.
 *
 * Key: roomCode (upper-cased)
 * Value: {
 * expectedPlayerIds: string[], — human playerIds from the finished game
 * reconnectedIds: Set<string>,— playerIds that have rejoined the room WS
 * timerId: NodeJS.Timeout,
 * tickId: NodeJS.Timeout,
 * expiresAt: number, — epoch ms
 * durationMs: number,
 * }
 *
 * Lifecycle:
 * - Set: _startRematchGatheringCountdown (legacy lobby gathering)
 * - Cleared: _cancelRematchGathering (called when countdown ends or all players rejoin)
 */
const _rematchGatheringState = new Map();

/** Pending bot turn timers: roomCode → timeout ID */
const _botTimers = new Map();

/**
 * Active bot-declaration-takeover countdown timers.
 * roomCode → { timerId, tickId, expiresAt }
 *
 * Set when a human's declaration is taken over by the bot.
 * Cleared when the declaration executes (or the turn changes).
 */
const _botDeclarationTimers = new Map();

/** Pending human turn timeout timers: roomCode → { timerId, tickId } */
const _turnTimers = new Map();

/**
 * Active post-declaration turn-selection timers (AC 28).
 * roomCode → { timerId, expiresAt, eligiblePlayers: string[] }
 *
 * Set when a human makes a correct declaration and multiple teammates are eligible.
 * Cleared when a `choose_next_turn` message arrives OR the 30-second timer fires.
 */
const _postDeclarationTimers = new Map();

/**
 * Rooms where the declaration-phase timer has already been granted for the
 * current turn. Edits, cancels and reopens never grant it again.
 *
 * Cleared only when the turn ends (_commitDraft) or the room is torn down,
 * never by cancelling a timer.
 */
const _declarationPhaseStarted = new Set();

/**
 * Active reconnect windows for disconnected human players.
 *
 * Key: `${roomCode}:${playerId}`
 * Value: {
 * roomCode: string,
 * originalDisplayName: string,
 * originalAvatarId: string|null,
 * originalIsGuest: boolean,
 * timerId: NodeJS.Timeout,
 * expiresAt: number // epoch ms
 * }
 */
const _reconnectWindows = new Map();

/**
 * Active concurrent reconnect timers (tick-emitting, per-player).
 * Key: `${roomCode}:${playerId}`
 * Value: `{ timerId, tickId, expiresAt }`
 */
const _reconnectTimers = new Map();

// Partial selection state is managed by partialSelectionStore (imported above).

/**
 * Tracks declarations taken over by the bot due to mid-declaration disconnect.
 *
 * When the active declarer disconnects while the DeclareModal is open, the
 * server marks the declaration as bot-controlled and preserves the partial
 * card-assignment state so the bot can continue from where the human left off.
 *
 * Key: roomCode (upper-cased)
 * Value: {
 * playerId: string, — the original human declarant
 * halfSuitId: string|null, — suit chosen in Step 1 (null if not yet chosen)
 * assignment: Record<string, string>, — already-assigned card→player mappings
 * }
 *
 * Lifecycle:
 * - Set: handlePlayerDisconnect (when active declarer disconnects mid-declaration)
 * - Cleared: handleDeclare / handleForcedFailedDeclaration / handleAskCard
 * (any action that ends the current declaration or supersedes it)
 */
const _botControlledDeclarations = new Map();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a bearer token to a user identity.
 * @param {string|null} token
 * @returns {Promise<{playerId: string, displayName: string, isGuest: boolean, guestRecoveryKey?: string|null}|null>}
 */
async function resolveUser(token, ws) {
  const user = await resolveSocketIdentity(ws, token, getSupabaseClient);
  if (!user) return null;
  const { userId, ...profile } = user;
  return { playerId: userId, ...profile };
}

// ---------------------------------------------------------------------------
// Bot turn scheduling
// ---------------------------------------------------------------------------

/**
 * Schedule a bot turn if the current-turn player is a bot.
 * @param {Object} gs
 */
function scheduleBotTurnIfNeeded(gs, elapsedMs = 0, minimumDelayMs = 0) {
  if (gs.askHandoff) return;
  if (gs.status !== 'active') return;

  if (getCardCount(gs, gs.currentTurnPlayerId) === 0) {
    const previousTurn = gs.currentTurnPlayerId;
    const recoveredTurn = _resolveValidTurn(gs, previousTurn);
    if (recoveredTurn !== previousTurn) {
      console.warn(
        `[game-ws] Recovered invalid turn holder in room ${gs.roomCode}: ` +
        `${previousTurn} had no cards, advanced turn to ${recoveredTurn}`
      );
      _advanceStalledTurn(gs.roomCode, previousTurn, recoveredTurn);
      return;
    }
  }

  const currentPlayer = gs.players.find((p) => p.playerId === gs.currentTurnPlayerId);
  if (!currentPlayer || !currentPlayer.isBot) return;

  // The returning human's clock starts once the seat reclaim commits.
  if (isInReclaimQueue(gs.roomCode, currentPlayer.playerId)) {
    return _executeReclaim(gs, currentPlayer.playerId);
  }
  // ─────────────────────────────────────────────────────────────────────────

  // Cancel any existing timer for this room (avoid double-fires)
  const existingTimer = _botTimers.get(gs.roomCode);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  const botDelayMs = (gs.botDelayMs ?? BOT_TURN_DELAY_MS) - elapsedMs;
  const timer = setTimeout(() => {
    _botTimers.delete(gs.roomCode);
    executeBotTurn(gs.roomCode, currentPlayer.playerId);
  }, Math.max(minimumDelayMs, botDelayMs));

  _botTimers.set(gs.roomCode, timer);
}

/**
 * Schedule a server-side turn timer for a human player.
 *
 * When it fires without action, the server auto-executes a move via bot logic.
 *
 * Broadcasts two event families so clients can display a countdown:
 * - Legacy `turn_timer` (start event) for backward compatibility with
 * existing client code that reads { playerId, durationMs, expiresAt }.
 * - `timer_start` / `timer_tick` / `timer_threshold` (every 1 s, plus a
 * one-time threshold event at ≤10 s) via timerService — broadcast to ALL
 * players in the room.
 *
 * @param {Object} gs
 */
function scheduleTurnTimerIfNeeded(gs) {
  if (gs.askHandoff) return;
  if (gs.status !== 'active') return;

  const currentPlayer = gs.players.find((p) => p.playerId === gs.currentTurnPlayerId);
  if (!currentPlayer || currentPlayer.isBot) return; // bots handled by _botTimers

  // Cancel any existing turn timer (timerService + metadata map).
  cancelTurnTimer(gs.roomCode);

  const playerId = gs.currentTurnPlayerId;
  const roomCode = gs.roomCode;

  // Start the countdown via timerService.
  // timerService handles: 1-second tick events, ≤10 s threshold event, and
  // the expiry callback — all broadcast to ALL connections.
  const { expiresAt } = timerService.startCountdownTimer(
    roomCode,
    'turn',
    playerId,
    HUMAN_TURN_TIMEOUT_MS,
    broadcastToGame,
    (rc, pid) => {
      _turnTimers.delete(rc);
      executeTimedOutTurn(rc, pid);
    },
  );

  // Also broadcast the legacy `turn_timer` event so existing client handlers
  // that read { type:'turn_timer', playerId, durationMs, expiresAt } continue
  // to work without modification.
  broadcastToGame(roomCode, {
    type:       'turn_timer',
    playerId,
    durationMs: HUMAN_TURN_TIMEOUT_MS,
    expiresAt,
  });

  // Track in _turnTimers so concurrent-timer infrastructure (reconnect window)
  // can detect an active turn timer via _turnTimers.has(roomCode).
  _turnTimers.set(roomCode, { playerId, expiresAt });
}

const _roomActions = new WeakMap();
const _abandoningSeats = new Set();
/** Seats (`${roomCode}:${playerId}`) whose returning socket is waiting on a queued reclaim. */
const _pendingReclaims = new Set();

function _serializeAction(handler) {
  return function run(roomCode, ...args) {
    const gs = getGame(roomCode);
    if (!gs) return Promise.resolve(handler(roomCode, ...args));
    const previous = _roomActions.get(gs);
    const execute = () => getGame(roomCode) === gs && handler(roomCode, ...args);
    const task = (previous ? previous.then(execute) : Promise.resolve(execute())).catch((error) => {
      console.error('[game-ws] Game action failed:', roomCode, error.message);
      _evictForRecovery(roomCode, gs);
    }).finally(() => {
      if (_roomActions.get(gs) === task) _roomActions.delete(gs);
    });
    _roomActions.set(gs, task);
    return task;
  };
}

function _evictForRecovery(roomCode, gs) {
  if (!gs || getGame(roomCode) !== gs) return;
  _clearRoomRuntimeState(roomCode);
  deleteGame(roomCode);
  for (const [playerId, ws] of getRoomConnections(roomCode)) {
    removeConnection(roomCode, playerId);
    sendJson(ws, { type: 'error', code: 'SAVE_FAILED', message: 'Reconnecting to verify the saved game.' });
    closeWithNotice(ws, 1011, 'Reload saved game');
  }
}

function _moveDraft(gs) {
  const draft = Object.create(gs);
  for (const field of ['hands', 'scores', 'declaredSuits', 'eliminatedPlayerIds', 'turnRecipients',
    'botKnowledge', 'botHalfSuitPresence', 'teamIntentMemory']) {
    if (gs[field] !== undefined) draft[field] = structuredClone(gs[field]);
  }
  draft.moveHistory = gs.moveHistory.slice();
  return draft;
}

async function _commitDraft(gs, changes) {
  if (gs.status === 'active' && ['completed', 'abandoned'].includes(changes.status)) {
    changes.players = finishedSeats(changes.players ?? gs.players);
  }
  if (gs.status === 'active' && changes.status === 'completed') {
    if (gs.startedAt != null) changes.matchDurationMs = Math.max(0, Date.now() - gs.startedAt);
    changes.rematchWindow = { roundId: crypto.randomUUID(), expiresAt: Date.now() + REMATCH_VOTE_TIMEOUT_MS };
  }
  const draft = Object.assign(Object.create(gs), changes);
  await persistGameState(gs, getSupabaseClient(), draft);
  if (getGame(gs.roomCode) !== gs) throw new Error('Game replaced during save');
  const turn = gs.currentTurnPlayerId;
  const moveCount = gs.moveHistory?.length;
  Object.assign(gs, changes);
  // A selection draft and the declaration clock belong to one turn, whichever path ends it.
  if (gs.currentTurnPlayerId !== turn || gs.moveHistory?.length !== moveCount) {
    clearRoomPartialSelections(gs.roomCode);
    _declarationPhaseStarted.delete(gs.roomCode);
  }
}

const _saveSeats = _serializeAction(async (roomCode, gs) => {
  if (getGame(roomCode) === gs && gs.status === 'active') await persistGameState(gs, getSupabaseClient());
});

function _persistSeatChange(gs) {
  return _saveSeats(gs.roomCode, gs);
}

async function _commitStalledTurn(roomCode, previousTurn, nextPlayerId) {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active' || gs.currentTurnPlayerId !== previousTurn) return;
  await _commitDraft(gs, { currentTurnPlayerId: nextPlayerId });
  broadcastStateUpdate(gs);
  scheduleBotTurnIfNeeded(gs);
  scheduleTurnTimerIfNeeded(gs);
}

const _advanceStalledTurn = _serializeAction(_commitStalledTurn);
const executeBotTurn = _serializeAction(_executeBotTurn);
const handleAskCard = _serializeAction(_handleAskCard);
const handleDeclare = _serializeAction(_handleDeclare);
const handleForcedFailedDeclaration = _serializeAction(_handleForcedFailedDeclaration);
const handleChooseNextTurn = _serializeAction(_handleChooseNextTurn);
const handleChooseTurnRecipient = _serializeAction(_handleChooseTurnRecipient);
const _setBotSpeed = _serializeAction(async (roomCode, delayMs) => {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active') return;
  await _commitDraft(gs, { botDelayMs: delayMs });
  broadcastStateUpdate(gs, undefined, 'game_state');
});

/**
 * Cancel the human turn timer (and its tick interval) for a room.
 * Call when a valid move is made or the room is torn down.
 * Also clears the declaration-phase-started flag.
 * @param {string} roomCode
 */
function cancelTurnTimer(roomCode) {
  // Delegate actual timer cancellation to timerService (handles tickId + timerId).
  timerService.cancelCountdownTimer(roomCode);
  // Clear the metadata entry used by concurrent-timer infrastructure.
  _turnTimers.delete(roomCode);
}

/**
 * Start (or replace) the turn timer with a 60-second declaration-phase timer.
 *
 * Called when the active player picks a half-suit to declare
 * (`declare_selecting`), or by older clients via a `partial_selection` with
 * `flow: 'declare'` and a non-empty `assignment`. Only the first call in a
 * turn does anything.
 *
 * Behaviour:
 * 1. Cancels the existing 60-second turn timer.
 * 2. Starts a 60-second DECLARATION_PHASE_TIMEOUT_MS timer that calls
 * `executeTimedOutTurn` on expiry (same as the original turn timer).
 * 3. Emits real-time `timer_tick` events every 1 second AND a `timer_threshold`
 * event at ≤10 s via timerService — broadcast to ALL players.
 * (Only the timer countdown is broadcast; the card-assignment choices remain
 * private until the player submits or times out.)
 * 4. Broadcasts a `declaration_timer` event to all seated players.
 *
 * Uses the shared countdown timer service for start, tick, and expiry events.
 *
 * @param {string} roomCode
 * @param {string} playerId — The declaring player who entered Step 2.
 */
function startDeclarationPhaseTimer(roomCode, playerId) {
  // One grant per turn, and only in place of this player's running turn clock.
  if (_declarationPhaseStarted.has(roomCode) || _turnTimers.get(roomCode)?.playerId !== playerId) return;
  _declarationPhaseStarted.add(roomCode);
  // Cancel the existing 60-second turn timer (via timerService + metadata map).
  cancelTurnTimer(roomCode);

  // Start the 60-second countdown via timerService.
  // Broadcasts `timer_start`, `timer_tick` (every 1 s), and `timer_threshold`
  // (once at ≤10 s) to ALL connections.
  const { expiresAt } = timerService.startCountdownTimer(
    roomCode,
    'declaration',
    playerId,
    DECLARATION_PHASE_TIMEOUT_MS,
    broadcastToGame,
    (rc, pid) => {
      _turnTimers.delete(rc);
      executeTimedOutTurn(rc, pid);
    },
  );

  // Track in _turnTimers with isDeclarationPhase flag so executeTimedOutTurn
  // can detect that a declaration was in progress when the timer fired.
  _turnTimers.set(roomCode, { playerId, expiresAt, isDeclarationPhase: true });

  // Broadcast the legacy `declaration_timer` event to ALL connections
  // (players) so everyone on the table can show the 60-second
  // countdown. Only the assignment details remain private — this event only
  // carries { playerId, durationMs, expiresAt }.
  broadcastToGame(roomCode, {
    type:       'declaration_timer',
    playerId,
    durationMs: DECLARATION_PHASE_TIMEOUT_MS,
    expiresAt,
  });
}

/**
 * Cancel the pending bot turn timer for a room.
 * Useful for test teardown when the previous test's disconnect handler
 * scheduled a bot turn that would otherwise fire into the next test.
 * @param {string} roomCode
 */
function cancelBotTimer(roomCode) {
  const t = _botTimers.get(roomCode);
  if (t) {
    clearTimeout(t);
    _botTimers.delete(roomCode);
  }
}

/**
 * Cancel an active bot-declaration-takeover countdown timer for a room.
 * Called when the turn ends (ask supersedes the declaration, game ends, etc.)
 * so the delayed auto-submit does not fire into the wrong game state.
 *
 * @param {string} roomCode
 */
function cancelBotDeclarationTimer(roomCode) {
  const entry = _botDeclarationTimers.get(roomCode);
  if (entry) {
    clearTimeout(entry.timerId);
    if (entry.tickId) clearInterval(entry.tickId);
    _botDeclarationTimers.delete(roomCode);
  }
}

// ---------------------------------------------------------------------------
// Post-declaration turn-selection timer (AC 28)
// ---------------------------------------------------------------------------

/**
 * Cancel and remove the post-declaration turn-selection timer for a room.
 * Safe to call even when no timer exists.
 * @param {string} roomCode
 */
function cancelPostDeclarationTimer(roomCode) {
  const entry = _postDeclarationTimers.get(roomCode);
  if (entry) {
    clearTimeout(entry.timerId);
    _postDeclarationTimers.delete(roomCode);
  }
}

/**
 * Cancel every reconnect window still running for a room.
 * Safe to call even when no reconnect timers exist.
 *
 * @param {string} roomCode
 */
function _cancelRoomReconnectTimers(roomCode) {
  const code = roomCode.toUpperCase();
  for (const [key, timer] of _seatHolds) {
    if (key.startsWith(code + ':')) {
      clearTimeout(timer);
      _seatHolds.delete(key);
    }
  }
  for (const [key, entry] of _reconnectWindows) {
    if (entry.roomCode?.toUpperCase() === code) {
      _cancelReconnectWindow(key);
    }
  }
}

/**
 * Return true when the room still has at least one active reconnect window.
 *
 * @param {string} roomCode
 * @returns {boolean}
 */
function _hasReconnectWindowsForRoom(roomCode) {
  const code = roomCode.toUpperCase();
  for (const entry of _reconnectWindows.values()) {
    if (entry.roomCode?.toUpperCase() === code) {
      return true;
    }
  }
  return false;
}

/**
 * Clear transient in-memory runtime state for a room that is ending early.
 *
 * @param {string} roomCode
 */
function _clearRoomRuntimeState(roomCode) {
  _cancelAskHandoff(getGame(roomCode));
  cancelTurnTimer(roomCode);
  cancelBotTimer(roomCode);
  cancelBotDeclarationTimer(roomCode);
  cancelPostDeclarationTimer(roomCode);
  _cancelRoomReconnectTimers(roomCode);
  clearRoomPartialSelections(roomCode);
  clearDisconnectRoom(roomCode);
  _botControlledDeclarations.delete(roomCode);
  _declarationPhaseStarted.delete(roomCode);
}

/**
 * Return true when every seat in the game is bot-controlled.
 *
 * @param {Object} gs
 * @returns {boolean}
 */
function _allPlayersAreBots(gs) {
  return Array.isArray(gs?.players) && gs.players.length > 0 && gs.players.every((player) => player.isBot);
}

/**
 * End an active room automatically when every seat is bot-controlled and no
 * reconnect window remains for any human player and no seated player is connected.
 *
 * @param {string} roomCode
 */
const _abandonGameIfAllBots = _serializeAction(async (roomCode) => {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active') return;
  if (!_allPlayersAreBots(gs)) return;
  if (_hasReconnectWindowsForRoom(roomCode)) return;
  // A late returner keeps its bot until the turn boundary but is still at the table.
  if (gs.players.some(player => getConnection(roomCode, player.playerId)?.readyState === 1 ||
      _pendingReclaims.has(`${roomCode}:${player.playerId}`))) return;

  await _commitDraft(gs, {
    status: 'abandoned',
    lastMove: EVERYONE_LEFT,
  });
  _finishAbandonedGame(gs);
});

function _finishAbandonedGame(gs) {
  const { roomCode } = gs;
  broadcastStateUpdate(gs);
  broadcastToGame(roomCode, { type: 'room_dissolved', reason: 'all_bots' });

  _clearRoomRuntimeState(roomCode);
  clearBlocklistRoom(roomCode);
  deleteGame(roomCode);
}

const _abandonSeat = _serializeAction(async (roomCode, playerId) => {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active') {
    sendJson(getConnection(roomCode, playerId), { type: 'error', code: 'GAME_NOT_ACTIVE', message: 'Game is not active' });
    return;
  }
  if (gs.players.some(player => player.playerId === playerId && player.abandoned)) return;
  const otherHumans = gs.players.filter(player => player.playerId !== playerId && !_isBotSeat(player));
  const connected = otherHumans.filter(player => getConnection(roomCode, player.playerId)?.readyState === 1);
  // A temporary bot keeps the seat reserved until the reconnect window expires.
  const remaining = connected.length ? connected : otherHumans.filter(player => !player.isBot || !player.botReplacedAt);
  const players = gs.players.map(player => player.playerId === playerId
    ? { ...player, isBot: true, abandoned: true, movesBeforeAbandon: gs.moveHistory.length } : player);
  const changes = { players };
  if (!remaining.length) {
    changes.status = 'abandoned';
    changes.lastMove = LAST_PLAYER_LEFT;
  } else if (gs.hostPlayerId === playerId) {
    changes.hostPlayerId = remaining[crypto.randomInt(remaining.length)].playerId;
  }
  await _commitDraft(gs, changes);

  const ws = getConnection(roomCode, playerId);
  removeConnection(roomCode, playerId);
  if (ws) closeWithNotice(ws, 4014, 'You abandoned this game');
  _cancelSeatHold(roomCode, playerId);
  const windowKey = `${roomCode}:${playerId}`;
  // Every client counts down to the player's return.
  if (_reconnectWindows.has(windowKey)) broadcastToGame(roomCode, { type: 'reconnect_expired', playerId });
  _cancelReconnectWindow(windowKey);
  removeFromReclaimQueue(roomCode, playerId);
  if (gs.status === 'abandoned') {
    _finishAbandonedGame(gs);
    return;
  }
  broadcastStateUpdate(gs);
  if (gs.currentTurnPlayerId !== playerId) return;
  handleDeclareSelecting(roomCode, playerId, null);
  clearPartialSelection(roomCode, playerId);
  cancelTurnTimer(roomCode);
  const selection = _postDeclarationTimers.get(roomCode);
  if (selection) {
    const recipient = chooseBotTurnRecipient(gs, playerId, selection.eligiblePlayers);
    if (recipient) await _handleChooseNextTurn(roomCode, playerId, recipient, null);
  } else if (!_botDeclarationTimers.has(roomCode)) {
    scheduleBotTurnIfNeeded(gs);
  }
});

/**
 * Start the 30-second post-declaration turn-selection timer.
 *
 * Called after a HUMAN player makes a CORRECT declaration. The declaring
 * team has POST_DECLARATION_TURN_SELECTION_MS (30 s) to choose which
 * eligible teammate takes the next turn. If no player sends a valid
 * `choose_next_turn` message, the server auto-selects a random eligible
 * player.
 *
 * Broadcasts `post_declaration_timer` to all seated players.
 *
 * @param {string} roomCode - Room the game is running in
 * @param {string} declarerId - The player who just made the declaration
 * @param {string[]} eligiblePlayers - Player IDs on the declaring team with cards
 */
function startPostDeclarationTimer(roomCode, declarerId, eligiblePlayers) {
  // Cancel any existing post-declaration timer (safety guard).
  cancelPostDeclarationTimer(roomCode);

  const expiresAt = Date.now() + POST_DECLARATION_TURN_SELECTION_MS;

  const selectOnExpiry = _serializeAction(async () => {
    if (_postDeclarationTimers.get(roomCode)?.timerId !== timerId) return;
    _postDeclarationTimers.delete(roomCode);

    const gs = getGame(roomCode);
    if (!gs || gs.status !== 'active') return;

    // Re-compute eligible players in case card counts changed during the window.
    const stillEligible = eligiblePlayers.filter(
      (pid) => getCardCount(gs, pid) > 0,
    );

    if (stillEligible.length === 0) {
      // No eligible players remain — fall through to normal turn scheduling.
      scheduleBotTurnIfNeeded(gs);
      scheduleTurnTimerIfNeeded(gs);
      return;
    }

    // Auto-select a random eligible player.
    const selected = stillEligible[Math.floor(Math.random() * stillEligible.length)];
    await _commitDraft(gs, { currentTurnPlayerId: selected });

    console.log(
      `[game-ws] Post-declaration timer expired for room ${roomCode} — ` +
      `auto-selected ${selected} (random from ${stillEligible.length} eligible)`
    );

    // Broadcast the selection to all clients.
    broadcastToGame(roomCode, {
      type:             'post_declaration_turn_selected',
      selectedPlayerId: selected,
      reason:           'timeout',
    });

    // Broadcast updated game state (currentTurnPlayerId changed).
    broadcastStateUpdate(gs, new Set());

    // Now schedule the selected player's turn.
    scheduleBotTurnIfNeeded(gs);
    scheduleTurnTimerIfNeeded(gs);
  });
  const timerId = setTimeout(() => selectOnExpiry(roomCode), POST_DECLARATION_TURN_SELECTION_MS);

  _postDeclarationTimers.set(roomCode, { timerId, expiresAt, declarerId, eligiblePlayers });

  // Broadcast timer start to ALL clients.
  broadcastToGame(roomCode, {
    type:            'post_declaration_timer',
    declarerId,
    eligiblePlayers,
    durationMs:      POST_DECLARATION_TURN_SELECTION_MS,
    expiresAt,
  });
}

/**
 * Handle a `choose_next_turn` message from a human player on the declaring team.
 *
 * Validates that:
 * 1. A post-declaration timer is currently active for the room.
 * 2. The chooser belongs to the declaring team.
 * 3. The recipient is in the eligible player list AND still has cards.
 *
 * On success: cancels the timer, updates `currentTurnPlayerId`, broadcasts
 * `post_declaration_turn_selected`, and schedules the selected player's turn.
 *
 * @param {string} roomCode
 * @param {string} chooserId - The player who sent the message
 * @param {string} recipientId - The teammate they chose
 * @param {import('ws').WebSocket|null} ws
 */
/**
 * Sanitize a partial selection for inclusion in a `bot_takeover` broadcast.
 *
 * Privacy guarantee: The `halfSuitId` and `assignment` chosen
 * during the declaration flow are PRIVATE to the declaring player — they must
 * NOT be broadcast to other players before the final `declare_suit` is sent.
 *
 * For the ASK flow, the half-suit and card are safe to include because the
 * `bot_takeover` event only fires AFTER the turn timer expires and the bot is
 * already auto-executing the move; the card choice is public at that point.
 *
 * @param {Object|null} partialState
 * @returns {Object|null} Sanitized version safe to broadcast.
 */
function sanitizePartialStateForBroadcast(partialState) {
  if (!partialState) return null;
  // Declaration flow: redact the chosen half-suit and assignment.
  // Other clients should only know that a declaration was in progress.
  if (partialState.flow === 'declare') {
    return { flow: 'declare' };
  }
  // Ask flow: safe to broadcast as-is (half-suit + card choice).
  return partialState;
}

// ---------------------------------------------------------------------------
// Bot-declaration takeover countdown
// ---------------------------------------------------------------------------

/**
 * Start a 30-second server-side countdown after a bot takes over a
 * declaration from a human player.
 *
 * Sequence:
 * 1. Pre-compute the completed assignment using completeBotFromPartial.
 * 2. Broadcast bot_declaration_timer to ALL players so the UI can show
 * a visible countdown bar (distinct from the private human declarant timer).
 * 3. Emit bot_declaration_timer_tick every TIMER_TICK_INTERVAL_MS to ALL
 * players for countdown re-sync.
 * 4. After BOT_DECLARATION_TAKEOVER_MS, auto-submit the declaration via
 * handleDeclare and broadcast the result to all players.
 *
 * Privacy: The assignment is NOT included in the timer broadcast — only the
 * duration/expiresAt fields are sent. The result is revealed when handleDeclare
 * emits declaration_result as usual.
 *
 * @param {string} roomCode
 * @param {string} playerId - Original human declarant (now bot-controlled)
 * @param {Object|null} effectivePartial - Partial state to complete from
 */
async function startBotDeclarationCountdown(roomCode, playerId, effectivePartial) {
  // Pre-compute the bot declaration decision right now
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active' || gs.currentTurnPlayerId !== playerId) return;

  const decision = completeBotFromPartial(gs, playerId, effectivePartial);
  // If bot cannot declare (e.g., fell back to ask or pass), execute immediately.
  if (decision.action !== 'declare') {
    if (decision.action === 'ask') {
      await handleAskCard(
        roomCode,
        playerId,
        decision.targetId,
        decision.cardId,
        undefined,
        null,
        false,
        decision.botAskNarration ?? null
      );
    }
    return;
  }

  const { halfSuitId, assignment } = decision;
  const expiresAt = Date.now() + BOT_DECLARATION_TAKEOVER_MS;

  // Emit tick events every TIMER_TICK_INTERVAL_MS to ALL connected clients
  const tickId = setInterval(() => {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      clearInterval(tickId);
      return;
    }
    broadcastToGame(roomCode, {
      type:        'bot_declaration_timer_tick',
      playerId,
      remainingMs: Math.max(0, remaining),
      expiresAt,
    });
  }, TIMER_TICK_INTERVAL_MS);

  const timerId = setTimeout(async () => {
    const entry = _botDeclarationTimers.get(roomCode);
    if (entry && entry.tickId) clearInterval(entry.tickId);
    _botDeclarationTimers.delete(roomCode);

    // Re-validate that this is still the active turn (game may have ended)
    const currentGs = getGame(roomCode);
    if (!currentGs || currentGs.status !== 'active' || currentGs.currentTurnPlayerId !== playerId) {
      return;
    }

    console.log(
      '[game-ws] Bot declaration timer expired for ' + playerId + ' in room ' + roomCode + ' — auto-submitting'
    );
    await handleDeclare(roomCode, playerId, halfSuitId, assignment, null, false);
  }, BOT_DECLARATION_TAKEOVER_MS);

  _botDeclarationTimers.set(roomCode, { timerId, tickId, expiresAt, playerId });

  // Broadcast the timer start to ALL clients (public — bot is visibly declaring)
  broadcastToGame(roomCode, {
    type:       'bot_declaration_timer',
    playerId,
    durationMs: BOT_DECLARATION_TAKEOVER_MS,
    expiresAt,
  });
}

// ---------------------------------------------------------------------------
// Reconnect window helpers
// ---------------------------------------------------------------------------

/**
 * Cancel and remove an existing reconnect window for a player.
 * Safe to call even when no window exists.
 * @param {string} key
 */
function _cancelReconnectWindow(key) {
  const entry = _reconnectWindows.get(key);
  if (entry) {
    clearTimeout(entry.timerId);
    if (entry.tickId) clearInterval(entry.tickId);
    _reconnectWindows.delete(key);
  }
}

/**
 * Cancel ALL active reconnect-window timers and clear the map.
 *
 * Exported for test teardown only — not used in production paths.
 * Calling this ensures no 60-second expiry timer fires after a test suite
 * has finished, preventing "Cannot log after tests are done" warnings.
 */
function _clearAllReconnectWindows() {
  for (const [, entry] of _reconnectWindows.entries()) {
    if (entry.timerId) clearTimeout(entry.timerId);
    if (entry.tickId)  clearInterval(entry.tickId);
  }
  _reconnectWindows.clear();
}

/** Pending seat holds. Key: `${roomCode}:${playerId}`, value: Timeout. */
const _seatHolds = new Map();

function _startSeatHold(roomCode, playerId) {
  const key = `${roomCode}:${playerId}`;
  if (_seatHolds.has(key)) return;
  const timer = setTimeout(() => {
    _seatHolds.delete(key);
    // Read the game at fire time: it may have ended, been replaced, or been reclaimed.
    const gs = getGame(roomCode);
    if (!gs || gs.status !== 'active') return;
    if (getConnection(roomCode, playerId)) return;
    const player = gs.players.find((p) => p.playerId === playerId);
    if (!player || player.isBot) return;
    _startReconnectWindow(gs, player);
    // A bot move now would cancel the bot declaration already announced for this turn.
    if (_botDeclarationTimers.has(roomCode) && gs.currentTurnPlayerId === playerId) cancelBotTimer(roomCode);
  }, SEAT_HOLD_MS);
  timer.unref();
  _seatHolds.set(key, timer);
}

function _holdAbsentSeats(gs) {
  for (const player of gs.players) {
    if (!player.isBot && !getConnection(gs.roomCode, player.playerId)) {
      _startSeatHold(gs.roomCode, player.playerId);
    }
  }
}

// Account and guest IDs are UUIDs. Older saves only identify a temporary stand-in by its owner's ID.
function _isBotSeat(player) {
  return player.abandoned === true || (player.isBot && !player.isGuest && !player.botReplacedAt && !isUuid(player.playerId));
}

function _cancelSeatHold(roomCode, playerId) {
  const key = `${roomCode}:${playerId}`;
  clearTimeout(_seatHolds.get(key));
  _seatHolds.delete(key);
}

/** Exported for test teardown only. */
function _clearAllSeatHolds() {
  for (const timer of _seatHolds.values()) clearTimeout(timer);
  _seatHolds.clear();
}

const _reclaimSeat = _serializeAction(async (roomCode, gs, playerId, event, identity) => {
  if (getGame(roomCode) !== gs || gs.status !== 'active') return;
  const player = gs.players.find(p => p.playerId === playerId);
  if (!player?.isBot || player.abandoned) return;
  if (event === 'seat_reclaimed' && !isInReclaimQueue(roomCode, playerId)) {
    if (gs.currentTurnPlayerId === playerId) scheduleBotTurnIfNeeded(gs);
    return;
  }
  if (gs.currentTurnPlayerId === playerId) cancelBotTimer(roomCode);
  const restored = { ...player, ...identity, isBot: false };
  restored.displayName = allowedName(playerId, restored.displayName);
  delete restored.botReplacedAt;
  const players = gs.players.map(p => p === player ? restored : p);
  await persistGameState(gs, getSupabaseClient(), Object.assign(Object.create(gs), { players }));
  if (getGame(roomCode) !== gs) return;

  Object.assign(player, restored);
  delete player.botReplacedAt;
  removeFromReclaimQueue(roomCode, playerId);
  if (event === 'seat_reclaimed' && !getConnection(roomCode, playerId)) _startSeatHold(roomCode, playerId);
  broadcastToViews(gs, ({ nameOf }) => ({ type: event, playerId, displayName: nameOf(player) }),
    event === 'player_reconnected' ? playerId : undefined);
  broadcastStateUpdate(gs, undefined, event === 'seat_reclaimed' ? 'game_players' : undefined);
  if (gs.currentTurnPlayerId === playerId && !_turnTimers.has(roomCode) &&
      !_postDeclarationTimers.has(roomCode) && !_botDeclarationTimers.has(roomCode)) {
    scheduleTurnTimerIfNeeded(gs);
  }
});

function _executeReclaim(gs, playerId) {
  return _reclaimSeat(gs.roomCode, gs, playerId, 'seat_reclaimed');
}

/**
 * Start the reconnect window for a disconnected human player.
 *
 * Immediately marks the player's game slot as bot-controlled so the game can
 * continue. Broadcasts `player_disconnected` to all remaining connections.
 * Schedules a bot turn if it is currently the disconnected player's turn.
 *
 * After RECONNECT_WINDOW_MS, if the player has not reconnected:
 * - The reconnect window entry is removed (bot keeps the slot permanently).
 * - `reconnect_expired` is broadcast to all remaining connections.
 *
 * @param {Object} gs - Current GameState (mutated in-place)
 * @param {Object} player - The player entry in gs.players (mutated in-place)
 */
function _startReconnectWindow(gs, player) {
  const playerId = player.playerId;
  const roomCode = gs.roomCode;

  // Cancel any stale window for this player (guard against rapid disconnect/reconnect)
  const key = `${roomCode}:${playerId}`;
  _cancelReconnectWindow(key);

  // Capture original player identity before switching to bot mode.
  const originalDisplayName = player.displayName;
  const originalAvatarId    = player.avatarId;
  const originalIsGuest     = player.isGuest;

  const expiresAt = Date.now() + RECONNECT_WINDOW_MS;

  // ── Human turn timer (concurrent) ────────────────────────────────────────
  // Start the turn timer BEFORE marking the player as bot so that
  // scheduleTurnTimerIfNeeded sees isBot === false and sets the 30-second
  // timer (rather than skipping it). This timer runs concurrently with
  // the reconnect window below. A live timer keeps its deadline: a refresh
  // mid-turn must not hand out a fresh 60 s.
  if (gs.currentTurnPlayerId === playerId && !_turnTimers.has(roomCode)) {
    scheduleTurnTimerIfNeeded(gs);
  }

  // Temporarily mark this seat as bot-controlled so the game can proceed.
  player.isBot = true;

  // ── Expiry timer ───────────────────────────────────────────────────────────
  const timerId = setTimeout(() => {
    const winEntry = _reconnectWindows.get(key);
    if (winEntry?.timerId !== timerId) return;
    if (winEntry.tickId) clearInterval(winEntry.tickId);
    _reconnectWindows.delete(key);
    if (getGame(roomCode) !== gs || gs.status !== 'active') return;
    console.log(
      `[game-ws] Reconnect window expired for player ${playerId} in room ${roomCode} ` +
      '— bot takes over permanently'
    );

    // ── Mark permanent bot assignment ───────────────────────────
    // Stamp the player object so late reconnects can be detected and queued
    // for the next turn boundary reclaim.
    const currentGs = getGame(roomCode);
    if (currentGs && currentGs.status === 'active') {
      const p = currentGs.players.find((pl) => pl.playerId === playerId);
      if (p && p.isBot) {
        p.botReplacedAt = Date.now();
        // Persist the permanent replacement to Supabase so crash recovery
        // can identify formerly-human slots.
        _persistSeatChange(currentGs).catch((err) => {
          console.error('[game-ws] Failed to persist botReplacedAt stamp:', err.message);
        });
      }
    }
    // ─────────────────────────────────────────────────────────────────────

    // Expiry event: clients remove the reconnect countdown for this player.
    broadcastToGame(roomCode, { type: 'reconnect_expired', playerId });

    // If every reconnect window has now closed and every seat is bot-controlled,
    // there is no human left to resume the game. End it automatically.
    void _abandonGameIfAllBots(roomCode);
  }, RECONNECT_WINDOW_MS);

  // ── Tick interval ─────────────────────────────────────────────────────────
  // Emit periodic ticks so clients can resync their countdown without
  // relying solely on the initial expiresAt timestamp.
  const tickId = setInterval(() => {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      clearInterval(tickId);
      return;
    }
    broadcastToGame(roomCode, {
      type:        'reconnect_tick',
      playerId,
      remainingMs: Math.max(0, remaining),
      expiresAt,
    });
  }, TIMER_TICK_INTERVAL_MS);

  _reconnectWindows.set(key, {
    roomCode,
    originalDisplayName,
    originalAvatarId,
    originalIsGuest,
    timerId,
    tickId,
    expiresAt,
  });

  // ── Broadcast events ───────────────────────────────────────────────────────
  // 1. player_disconnected: existing event (backwards-compat), includes deadline.
  broadcastToGame(roomCode, {
    type:              'player_disconnected',
    playerId,
    reconnectWindowMs: RECONNECT_WINDOW_MS,
    expiresAt,
  }, playerId);

  // 2. reconnect_timer: new canonical start event with standardised shape,
  // broadcast to ALL clients (including the disconnected one if reconnecting).
  broadcastToGame(roomCode, {
    type:       'reconnect_timer',
    playerId,
    durationMs: RECONNECT_WINDOW_MS,
    expiresAt,
  });

  // Broadcast updated player list so the bot badge appears on the seat.
  broadcastStateUpdate(gs);

  // ── Bot timer ─────────────────────────────────────────────────────────────
  // Schedule the bot to act after the bot-turn delay. This runs alongside the
  // 60-second turn timer (both fire concurrently); whichever fires first wins.
  if (gs.currentTurnPlayerId === playerId) {
    scheduleBotTurnIfNeeded(gs);
  }

  console.log(
    `[game-ws] Player ${playerId} disconnected from room ${roomCode} — ` +
    `concurrent ${HUMAN_TURN_TIMEOUT_MS / 1000}s turn timer + ${RECONNECT_WINDOW_MS / 1000}s reconnect window started`
  );
}

// ---------------------------------------------------------------------------
// Public reconnect timer API (exported for external use and testing)
// ---------------------------------------------------------------------------

/**
 * Start the reconnect window (tick-emitting) for a disconnected player.
 *
 * This is a lightweight public API that emits events via _reconnectTimers (as
 * opposed to the full-featured _startReconnectWindow which also manages player
 * state). Use this when you only need the timer+event infrastructure without
 * the bot-slot logic.
 *
 * Emits:
 * `reconnect_timer` — start event broadcast to all clients
 * `reconnect_tick` — every TIMER_TICK_INTERVAL_MS (5 s)
 * `reconnect_expired`— when window closes without reconnect
 *
 * @param {string} roomCode
 * @param {string} playerId
 */
function startReconnectWindow(roomCode, playerId) {
  const key = `${roomCode}:${playerId}`;

  // Cancel any stale timer entry
  const existing = _reconnectTimers.get(key);
  if (existing) {
    clearTimeout(existing.timerId);
    if (existing.tickId) clearInterval(existing.tickId);
    _reconnectTimers.delete(key);
  }

  const expiresAt = Date.now() + RECONNECT_WINDOW_MS;

  // Start event
  broadcastToGame(roomCode, {
    type:       'reconnect_timer',
    playerId,
    durationMs: RECONNECT_WINDOW_MS,
    expiresAt,
  });

  // Tick events
  const tickId = setInterval(() => {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      clearInterval(tickId);
      return;
    }
    broadcastToGame(roomCode, {
      type:        'reconnect_tick',
      playerId,
      remainingMs: Math.max(0, remaining),
      expiresAt,
    });
  }, TIMER_TICK_INTERVAL_MS);

  // Expiry timer
  const timerId = setTimeout(() => {
    const entry = _reconnectTimers.get(key);
    if (entry && entry.tickId) clearInterval(entry.tickId);
    _reconnectTimers.delete(key);
    broadcastToGame(roomCode, { type: 'reconnect_expired', playerId });
    console.log(`[game-ws] reconnect_expired for player ${playerId} in room ${roomCode}`);
  }, RECONNECT_WINDOW_MS);

  _reconnectTimers.set(key, { timerId, tickId, expiresAt });
}

/**
 * Cancel the tick-based reconnect window for a player.
 *
 * Works for both _reconnectTimers (startReconnectWindow) entries and
 * _reconnectWindows (_startReconnectWindow) entries for the given room.
 *
 * @param {string} roomCode
 * @param {string} playerId
 */
function cancelReconnectWindow(roomCode, playerId) {
  // Tick-based timer (_reconnectTimers)
  const key   = `${roomCode}:${playerId}`;
  const entry = _reconnectTimers.get(key);
  if (entry) {
    clearTimeout(entry.timerId);
    if (entry.tickId) clearInterval(entry.tickId);
    _reconnectTimers.delete(key);
  }
  _cancelReconnectWindow(key);
}

/**
 * Handle a player disconnect — single public entry point for disconnect-triggered
 * timer logic. Unlike _startReconnectWindow this function does NOT mutate the
 * game state (no bot marking) — it only starts the timer infrastructure and
 * emits events.
 *
 * Orchestrates the concurrent timer sequence:
 * 1. Broadcasts `player_disconnected` to all OTHER connected clients.
 * 2. If the game is active: starts the reconnect window
 * (`reconnect_timer` → `reconnect_tick` → `reconnect_expired`).
 * 3. If the disconnected player holds the active turn: ALSO starts the
 * 60-second turn timer concurrently (`turn_timer` → `turn_timer_tick`
 * → `bot_takeover`).
 *
 *
 * @param {string} roomCode
 * @param {string} playerId
 */
function handlePlayerDisconnect(roomCode, playerId) {
  if (!getGame(roomCode)?.players.some(player => player.playerId === playerId)) return;

  // Notify remaining clients
  broadcastToGame(roomCode, { type: 'player_disconnected', playerId }, playerId);

  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active') return;

  // ── Detect mid-declaration disconnect ─────────────────────────────────────
  // If the disconnecting player is currently the active turn holder AND they
  // are mid-declaration (DeclareModal open), mark the declaration as bot-
  // controlled and preserve the already-assigned card mappings so the bot
  // can continue from exactly where the human left off.
  if (gs.currentTurnPlayerId === playerId) {
    const partial    = getPartialSelection(roomCode, playerId);

    // Two signals that indicate the player is mid-declaration:
    // 1. the draft is a 'declare' draft (player chose a suit)
    // 2. _declarationPhaseStarted has the roomCode (declaration phase timer fired)
    const isMidDeclaration =
      partial?.flow === 'declare' ||
      _declarationPhaseStarted.has(roomCode);

    if (isMidDeclaration) {
      const halfSuitId = partial?.flow === 'declare' ? partial.halfSuitId : null;
      const assignment = (partial?.flow === 'declare' && partial.assignment)
        ? { ...partial.assignment }
        : {};

      _botControlledDeclarations.set(roomCode, {
        playerId,
        halfSuitId,
        assignment,
      });

      console.log(
        `[game-ws] Player ${playerId} disconnected mid-declaration in room ${roomCode} — ` +
        `bot takeover marked (halfSuit=${halfSuitId}, ` +
        `assigned=${Object.keys(assignment).length}/6)`
      );
    }
  }

  // ── Concurrent timers ──────────────────────────────────────────────────────
  // 1. Always start the reconnect window for any human player
  startReconnectWindow(roomCode, playerId);

  // 2. If this player holds the active turn, also start the 60-second turn timer
  if (gs.currentTurnPlayerId === playerId) {
    scheduleTurnTimerIfNeeded(gs);
  }
}

// A message stamped with an older moveCount was made for a turn that has already ended.
function _acceptsDraft(gs, playerId, moveCount) {
  return Boolean(gs) && gs.status === 'active' && !gs.askHandoff && gs.currentTurnPlayerId === playerId &&
    (moveCount === undefined || moveCount === gs.moveHistory.length);
}

function _canPlayHalfSuit(gs, playerId, halfSuitId) {
  const cards = buildHalfSuitMap(gs.variant).get(halfSuitId);
  const hand = getHand(gs, playerId);
  return !!cards && !isHalfSuitDeclared(gs, halfSuitId) && cards.some(card => hand.has(card));
}

// Other seats learn only whether a declaration is in progress, never the draft itself.
function _replaceDraft(roomCode, playerId, draft) {
  const wasDeclaring = getPartialSelection(roomCode, playerId)?.flow === 'declare';
  if (draft) setPartialSelection(roomCode, playerId, draft);
  else clearPartialSelection(roomCode, playerId);
  const declaring = draft?.flow === 'declare';
  if (declaring !== wasDeclaring) {
    broadcastToGame(roomCode, { type: 'declaration_activity', declarerId: playerId, active: declaring }, playerId);
  }
}

/**
 * Store a private suit selection for the declaring player (Step 1 of DeclareModal).
 *
 * Called when the active player sends `declare_selecting` — they have picked
 * a half-suit to declare but have not yet confirmed. The suit replaces the
 * player's draft so `executeTimedOutTurn` continues the correct suit if the
 * timer fires. It is NEVER broadcast to other players.
 *
 * Pass `halfSuitId = null | undefined` to clear a declare draft (player
 * pressed "Back" to return to Step 1 or closed the modal).
 *
 * @param {string} roomCode
 * @param {string} playerId
 * @param {string|null} halfSuitId
 * @param {number} [moveCount]
 */
function handleDeclareSelecting(roomCode, playerId, halfSuitId, moveCount) {
  const gs = getGame(roomCode);
  if (!_acceptsDraft(gs, playerId, moveCount)) return;
  if (typeof halfSuitId === 'string' && halfSuitId.length > 0) {
    if (!_canPlayHalfSuit(gs, playerId, halfSuitId)) return;
    _replaceDraft(roomCode, playerId, { flow: 'declare', halfSuitId });
    startDeclarationPhaseTimer(roomCode, playerId);
  } else if (getPartialSelection(roomCode, playerId)?.flow === 'declare') {
    _replaceDraft(roomCode, playerId, null);
  }
}

/**
 * Auto-execute a move for a human player who timed out.
 * Uses bot logic to pick the best available action.
 *
 * Before executing the move, broadcasts a `bot_takeover` event to all clients
 * in the room so they can display a takeover animation. The event includes any
 * partial card-selection state the player reported via `partial_selection`
 * messages while navigating the 3-step wizard.
 *
 * ── Privacy boundary ───────────────────────────────────────────
 * The `bot_takeover` broadcast uses a SANITIZED version of the partial state:
 * • For the ask flow: includes halfSuitId/cardId (already-public intent).
 * • For the declare flow: only `{ flow: 'declare' }` — never the halfSuitId
 * or assignment, which remain private until `declare_suit` is submitted.
 * The full partial state (with halfSuitId) is passed to `completeBotFromPartial`
 * internally so the bot can continue the correct declaration.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * @param {string} roomCode
 * @param {string} playerId
 */
async function executeTimedOutTurn(roomCode, playerId) {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active' || gs.currentTurnPlayerId !== playerId) return;

  if (gs.askHandoff) return;

  console.log(`[game-ws] Turn timeout for player ${playerId} in room ${roomCode} — auto-moving`);

  // Retrieve any partial selection the player had in progress, then clear it.
  const partialState = getPartialSelection(roomCode, playerId);
  clearPartialSelection(roomCode, playerId);

  // Broadcast bot_takeover with SANITIZED partial state — never reveals which
  // half-suit the declaring player had selected before confirmation.
  broadcastToGame(roomCode, {
    type:         'bot_takeover',
    playerId,
    partialState: sanitizePartialStateForBroadcast(partialState),
  });

  // ── AC 24: Declaration timer expiry with incomplete assignment → forced failure ──
  //
  // When a CONNECTED human player (not in the reconnect window) times out
  // while mid-declaration with fewer than all 6 cards assigned, the server
  // treats the attempt as a failed declaration and awards the point to the
  // opposing team.
  //
  // A DISCONNECTED player (held, or in `_reconnectWindows`) falls through to the bot-
  // completion path so the seat's bot can finish the declaration instead.
  if (partialState?.flow === 'declare') {
    const key = `${roomCode}:${playerId}`;
    const isDisconnected = _reconnectWindows.has(key) || _seatHolds.has(key);
    if (!isDisconnected) {
      const halfSuitId    = partialState.halfSuitId;
      const assignment    = partialState.assignment ?? {};
      const assignedCount = Object.keys(assignment).length;
      // All half-suits have exactly 6 cards; fewer than 6 means incomplete.
      if (halfSuitId && assignedCount < 6) {
        await handleForcedFailedDeclaration(roomCode, playerId, halfSuitId);
        return;
      }
      // If exactly 6 cards are assigned, fall through to completeBotFromPartial
      // which will validate and execute the complete declaration.
    }
  }

  // ── Bot declaration takeover countdown ────────────────
  // When the human timed out mid-declaration (either with a complete 6-card
  // assignment OR while disconnected), start a 30-second visible countdown
  // before the bot auto-submits. This gives all clients time to show a
  // "bot is declaring" progress bar. The assignment is pre-computed now
  // but not revealed until the timer fires and handleDeclare broadcasts the result.
  if (partialState?.flow === 'declare') {
    await startBotDeclarationCountdown(roomCode, playerId, partialState);
    return;
  }
  // ─────────────────────────────────────────────────────────────────────────

  // Complete the action: use partial state if available, otherwise full bot logic.
  const decision = completeBotFromPartial(gs, playerId, partialState);
  if (decision.action === 'ask') {
    await handleAskCard(
      roomCode,
      playerId,
      decision.targetId,
      decision.cardId,
      undefined,
      null,
      false,
      decision.botAskNarration ?? null
    );
  } else if (decision.action === 'declare') {
    await handleDeclare(roomCode, playerId, decision.halfSuitId, decision.assignment, null, false);
  }
}

function _moveCountOf(msg) {
  return Number.isInteger(msg.moveCount) ? msg.moveCount : undefined;
}

function _assignmentsToPlayersWithCards(gs, assignment) {
  return Object.fromEntries(Object.entries(assignment).filter(([, playerId]) => getCardCount(gs, playerId) > 0));
}

/**
 * Store a partial card-selection state reported by the active player.
 *
 * Only accepted if:
 * - The game is active.
 * - The sender is the current-turn player.
 *
 * The stored partial is used by `executeTimedOutTurn` to deterministically
 * complete the move from where the player left off.
 *
 * Partial selection shapes (mirroring partialSelectionStore contract):
 * Ask step 2 (half-suit chosen):
 * { flow: 'ask', halfSuitId: string }
 * Ask step 3 (card also chosen):
 * { flow: 'ask', halfSuitId: string, cardId: string }
 * Declare (suit chosen + current assignment):
 * { flow: 'declare', halfSuitId: string, assignment: Record<string,string> }
 *
 * @param {string} roomCode
 * @param {string} playerId - The player reporting their partial state.
 * @param {string|undefined} flow - 'ask' or 'declare'; undefined clears the draft
 * @param {string|undefined} halfSuitId
 * @param {string|undefined} cardId - Only for 'ask' flow (step 3)
 * @param {Object|undefined} assignment - Only for 'declare' flow
 * @param {number} [moveCount] - The moveCount the client saw when it made the selection
 */
function handlePartialSelection(roomCode, playerId, flow, halfSuitId, cardId, assignment, moveCount) {
  const gs = getGame(roomCode);
  if (!_acceptsDraft(gs, playerId, moveCount)) return;
  if (flow === undefined) {
    _replaceDraft(roomCode, playerId, null);
    return;
  }
  if (flow !== 'ask' && flow !== 'declare') return; // ignore unknown flows
  if (!_canPlayHalfSuit(gs, playerId, halfSuitId)) return;

  const partial = { flow, halfSuitId };
  if (flow === 'ask' && typeof cardId === 'string') {
    partial.cardId = cardId;
  }
  if (flow === 'declare' && assignment && typeof assignment === 'object') {
    partial.assignment = _assignmentsToPlayersWithCards(gs, assignment);
  }

  _replaceDraft(roomCode, playerId, partial);

  // Older clients report assignments here instead of sending declare_selecting.
  if (partial.assignment && Object.keys(partial.assignment).length > 0) {
    startDeclarationPhaseTimer(roomCode, playerId);
  }
}

/**
 * Execute a bot turn.
 * @param {string} roomCode
 * @param {string} botId
 */
async function _executeBotTurn(roomCode, botId) {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active') return;
  if (gs.askHandoff) return;
  if (gs.currentTurnPlayerId !== botId) return; // Turn changed since scheduled

  // Guard: if a disconnected human player reclaimed their seat while this
  // timer was in flight, their isBot flag is now false. Do not execute.
  const currentPlayer = gs.players.find((p) => p.playerId === botId);
  if (!currentPlayer || !currentPlayer.isBot) return;

  const decision = decideBotMove(gs, botId);

  if (decision.action === 'ask') {
    const botBatch = decision.knownAskCardIds && { known: decision.knownAskCardIds, attempted: [] };
    await _handleAskCard(
      roomCode,
      botId,
      decision.targetId,
      decision.cardId,
      undefined,
      null,
      true,
      decision.botAskNarration ?? null,
      botBatch
    );
  } else if (decision.action === 'declare') {
    await _handleDeclare(roomCode, botId, decision.halfSuitId, decision.assignment, null, true);
  }
  // 'pass' — decideBotMove could not find any valid move.
  // This should be extremely rare; the emergency fallbacks in decideBotMove
  // should have caught it first. If we reach here the game state is genuinely
  // stuck (e.g. all remaining cards on the bot's team but declare is blocked).
  // Advance the turn past this bot to prevent an infinite loop.
  else {
    console.error(
      `[game-ws] Bot returned pass in room ${roomCode} for ${botId}; ` +
      `advancing turn to prevent infinite loop`
    );

    // Attempt to find any player other than this bot who can take the turn.
    const gs2 = getGame(roomCode);
    if (gs2 && gs2.status === 'active' && gs2.currentTurnPlayerId === botId) {
      const next = gs2.players.find(
        (p) => p.playerId !== botId && getCardCount(gs2, p.playerId) > 0
      );
      if (next) {
        await _commitStalledTurn(roomCode, botId, next.playerId);
        return;
      }
    }
    scheduleBotTurnIfNeeded(gs2 ?? gs);
    scheduleTurnTimerIfNeeded(gs2 ?? gs);
  }
}

// ---------------------------------------------------------------------------
// Action handlers (shared between human WS messages and bot execution)
// ---------------------------------------------------------------------------

function sanitizeAskBatchCardIds(gs, askerId, targetId, cardId, batchCardIds) {
  if (!Array.isArray(batchCardIds) || batchCardIds.length <= 1) return undefined;

  const requestedHalfSuitId = cardHalfSuit(gs, cardId);
  const askerHand = getHand(gs, askerId);
  const sanitizedCardIds = [];

  for (const candidate of batchCardIds) {
    if (typeof candidate !== 'string' || sanitizedCardIds.includes(candidate)) continue;
    if (cardHalfSuit(gs, candidate) !== requestedHalfSuitId) continue;

    if (candidate !== cardId && !askerHand.has(candidate)) {
      const validation = validateAsk(gs, askerId, targetId, candidate);
      if (!validation.valid) continue;
    }

    sanitizedCardIds.push(candidate);
  }

  if (!sanitizedCardIds.includes(cardId)) {
    sanitizedCardIds.unshift(cardId);
  }

  return sanitizedCardIds.length > 1 ? sanitizedCardIds : undefined;
}

function _publicBotAskCards(gs, targetId, { attempted, known }, success) {
  const cards = [...attempted];
  if (success) {
    const publicHoldings = gs.botKnowledge.get(targetId);
    // Stop at the first private deduction so the fan never announces a hidden rank or skips ahead.
    for (const card of known.slice(attempted.length)) {
      if (publicHoldings?.get(card) !== true) break;
      cards.push(card);
    }
  }
  return cards.length > 1 ? cards : undefined;
}

function _cancelAskHandoff(gs) {
  if (!gs) return;
  clearTimeout(gs.askHandoff?.timer);
  delete gs.askHandoff;
}

const _continueBotBatch = _serializeAction(async (roomCode, gs, handoff, release) => {
  if (getGame(roomCode) !== gs || gs.askHandoff !== handoff) return;
  const { askerId, targetId, botBatch } = handoff;
  const player = gs.players.find(p => p.playerId === askerId);
  if (player?.isBot && !isInReclaimQueue(roomCode, askerId)) {
    const next = chooseBotAskContinuation(gs, askerId, targetId, botBatch.attempted, botBatch.known);
    if (next) {
      await _handleAskCard(roomCode, askerId, targetId, next.cardId, undefined, null, true,
        next.botAskNarration, botBatch);
      return;
    }
  }
  release();
});

function _holdTurnForAsk(gs, askerId, targetId, cardId, batch, success, botBatch) {
  const speed = gs.botDelayMs ?? BOT_TURN_DELAY_MS;
  const previous = gs.askHandoff;
  const newlyShownCard = Boolean(previous && botBatch && !previous.batch?.includes(cardId));
  const { checkMs, replyMs, motionMs, pauseMs } = getAskTiming(speed, Boolean(previous), success, newlyShownCard);
  const now = Date.now();
  const playbackEndsAt = Math.max(now, previous?.playbackEndsAt ?? now) + checkMs + replyMs + motionMs;
  const nextCardId = !botBatch && success && batch?.slice(batch.indexOf(cardId) + 1).find(id => !getHand(gs, askerId).has(id));
  const roomCode = gs.roomCode;
  clearTimeout(previous?.timer);
  const release = () => {
    _cancelAskHandoff(gs);
    if (gs.status !== 'active') return;
    broadcastStateUpdate(gs, undefined, 'game_state');
    // Humans can act at card exit; automatic turns leave time to read the result.
    scheduleBotTurnIfNeeded(gs, Date.now() - now, pauseMs);
    scheduleTurnTimerIfNeeded(gs);
  };
  const timer = setTimeout(() => {
    if (getGame(roomCode) !== gs || gs.askHandoff?.timer !== timer) return;
    if (botBatch && success && botBatch.attempted.length <= botBatch.known.length) {
      return _continueBotBatch(roomCode, gs, gs.askHandoff, release);
    }
    release();
  }, playbackEndsAt - now);
  gs.askHandoff = { askerId, targetId, batch, nextCardId, playbackEndsAt, timer, botBatch };
  return { checkMs, replyMs, motionMs };
}

function _turnOnHold(gs, ws) {
  if (!gs.askHandoff) return false;
  if (ws) sendJson(ws, { type: 'error', code: 'ASK_RESOLVING', message: 'Let this ask finish first.' });
  return true;
}

/**
 * Handle an ask-card action.
 *
 * ── Privacy boundary ────────────────────────────────────────────────────────
 * The "in-progress selection" phase (player opens the modal, picks a card,
 * and selects a target) is PURELY LOCAL to the active player's browser.
 * No WebSocket event is emitted until the player explicitly clicks "Ask",
 * at which point a single `ask_card` message is sent here.
 *
 * Server-side enforcement:
 * 1. validateAsk() rejects any message from a non-active player with
 * NOT_YOUR_TURN — the error is returned ONLY to the sender's WS (`ws`),
 * not broadcast to the room. No other player learns about the attempt.
 * 2. If validation fails for any other reason (ALREADY_HELD, SAME_TEAM, etc.)
 * the error is similarly returned ONLY to `ws` and the function returns
 * immediately without touching game state or broadcasting anything.
 * 3. Only after a VALID ask is applied does `broadcastToGame` fire for
 * `ask_result`, `game_state`, and `game_players`.
 * 4. `hand_update` is sent only to the two affected players (asker and
 * target) via `broadcastStateUpdate(gs, changedHands)`.
 * send any message, never reaching this function.
 * 6. Unrecognised message types (e.g. any future "preview" event) are
 * rejected with UNKNOWN_TYPE at the switch-default handler — only to
 * the sender. They never reach this function.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * @param {string} roomCode
 * @param {string} askerId
 * @param {string} targetId
 * @param {string} cardId
 * @param {string[]|import('ws').WebSocket|null|undefined} batchCardIdsOrWs
 * @param {import('ws').WebSocket|boolean|null} wsOrIsBot - The asker's WS (null for bots)
 * @param {boolean} maybeIsBot
 * @param {{ reason: string, sourcePlayerId?: string, focusCardId?: string }|null} [botAskNarration]
 * @param {{ known: string[], attempted: string[] }|null} [botBatch]
 */
async function _handleAskCard(
  roomCode,
  askerId,
  targetId,
  cardId,
  batchCardIdsOrWs,
  wsOrIsBot = null,
  maybeIsBot = false,
  botAskNarration = null,
  botBatch = null
) {
  const usingBatchCardIds = Array.isArray(batchCardIdsOrWs) || batchCardIdsOrWs === undefined;
  const batchCardIds = usingBatchCardIds ? batchCardIdsOrWs : undefined;
  const ws = usingBatchCardIds ? wsOrIsBot : batchCardIdsOrWs;
  const isBot = usingBatchCardIds
    ? maybeIsBot
    : typeof wsOrIsBot === 'boolean'
      ? wsOrIsBot
      : maybeIsBot;
  const gs = getGame(roomCode);
  if (!gs) {
    if (ws) sendJson(ws, { type: 'error', message: 'Game not found', code: 'GAME_NOT_FOUND' });
    return;
  }

  const held = gs.askHandoff;
  const continuesFan = held && held.askerId === askerId && held.targetId === targetId &&
    ((botBatch && held.botBatch === botBatch) ||
     (held.nextCardId === cardId && Array.isArray(batchCardIds) && batchCardIds.includes(cardId)));
  if (!continuesFan && _turnOnHold(gs, ws)) return;
  const validation = validateAsk(gs, askerId, targetId, cardId);
  if (!validation.valid) {
    if (ws) sendJson(ws, { type: 'error', message: validation.error, code: validation.errorCode });
    return;
  }

  // Cancel human turn timer — valid action received
  cancelTurnTimer(roomCode);

  // Clear any stored partial selection for this player (move is complete)
  clearPartialSelection(roomCode, askerId);
  // Clear bot-controlled declaration tracking — ask supersedes any mid-declaration state
  _botControlledDeclarations.delete(roomCode);
  // Cancel any active bot-declaration countdown — ask supersedes the pending declaration
  cancelBotDeclarationTimer(roomCode);
  cancelPostDeclarationTimer(roomCode);

  let publicBatchCardIds;
  if (botBatch) {
    botBatch = { ...botBatch, attempted: [...botBatch.attempted, cardId] };
  } else {
    publicBatchCardIds = continuesFan ? held.batch : sanitizeAskBatchCardIds(gs, askerId, targetId, cardId, batchCardIds);
  }
  if (botAskNarration?.focusCardId && botAskNarration.focusCardId !== cardId) {
    const { focusCardId, ...publicNarration } = botAskNarration;
    botAskNarration = publicNarration;
  }

  const draft = _moveDraft(gs);
  const { success, newTurnPlayerId } = applyAsk(draft, askerId, targetId, cardId);
  updateKnowledgeAfterAsk(draft, askerId, targetId, cardId, success);
  updateTeamIntentAfterAsk(draft, askerId, cardId, success);
  await _commitDraft(gs, draft);
  const changedHands = success ? new Set([askerId, targetId]) : new Set();

  if (botBatch) publicBatchCardIds = _publicBotAskCards(gs, targetId, botBatch, success);
  const animation = _holdTurnForAsk(gs, askerId, targetId, cardId, publicBatchCardIds, success, botBatch);
  const voiceEventId = crypto.randomUUID();
  const serverTime = Date.now();
  broadcastToViews(gs, view => ({
    type:            'ask_result',
    voiceEventId, serverTime,
    animation,
    askerId,
    targetId,
    cardId,
    ...(publicBatchCardIds ? { batchCardIds: publicBatchCardIds } : {}),
    ...(isBot && botAskNarration ? { botAskNarration } : {}),
    success,
    newTurnPlayerId,
    lastMove: describeLastMove(gs, view),
  }));

  // Broadcast updated state + personalized hands
  broadcastStateUpdate(gs, changedHands);
}

// ---------------------------------------------------------------------------
// Forced-failed declaration handler (AC 24)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Player elimination
// ---------------------------------------------------------------------------

/**
 * Process players who were newly eliminated (hand dropped to 0) after a
 * declaration. For each eliminated player:
 * - Broadcasts `player_eliminated` to ALL connections in the room.
 * - If the player is a bot: auto-picks first eligible teammate as turn
 * recipient and stores it in `gs.turnRecipients`.
 * - If the player is human: sends a targeted `choose_turn_recipient_prompt`
 * with the list of eligible teammates so the client can show a modal.
 *
 * @param {Object} gs - Live GameState (already mutated with eliminations)
 * @param {string[]} newlyEliminated - Player IDs whose hands just reached 0
 */
function _assignEliminatedBots(gs, eliminatedIds) {
  for (const id of eliminatedIds) {
    const player = gs.players.find(p => p.playerId === id);
    if (!player?.isBot) continue;
    const teammates = getTeamPlayers(gs, player.teamId).filter(p => getCardCount(gs, p.playerId) > 0);
    const recipient = gs.botDifficulty === 'hard'
      ? chooseBotTurnRecipient(gs, id, teammates.map(p => p.playerId))
      : teammates[0]?.playerId;
    if (recipient) gs.turnRecipients.set(id, recipient);
  }
}

function _processNewlyEliminatedPlayers(gs, newlyEliminated) {
  if (!newlyEliminated || newlyEliminated.length === 0) return;

  const roomCode = gs.roomCode;

  if (!gs.turnRecipients) gs.turnRecipients = new Map();

  for (const eliminatedId of newlyEliminated) {
    const eliminatedPlayer = gs.players.find((p) => p.playerId === eliminatedId);
    if (!eliminatedPlayer) continue;

    // Broadcast elimination to all connected clients (included in game_players
    // too via isEliminated flag, but this explicit event helps clients animate
    // and display a toast immediately).
    broadcastToViews(gs, ({ nameOf }) => ({
      type:        'player_eliminated',
      playerId:    eliminatedId,
      displayName: nameOf(eliminatedPlayer),
      teamId:      eliminatedPlayer.teamId,
    }));

    // Find eligible teammates: same team, not eliminated, still have cards.
    const eligibleTeammates = getTeamPlayers(gs, eliminatedPlayer.teamId).filter(
      (p) => p.playerId !== eliminatedId && getCardCount(gs, p.playerId) > 0
    );

    if (!eliminatedPlayer.isBot) {
      // Human: send a targeted prompt so the client can show the choose-modal.
      // AC 31: if no eligible teammates remain (last survivor scenario — the
      // eliminated player's entire team is now out), skip the prompt entirely.
      // There is nobody to pass the turn to, so the choice is meaningless.
      if (eligibleTeammates.length > 0) {
        const ws = getConnection(roomCode, eliminatedId);
        if (ws) {
          const { nameOf } = viewFor(eliminatedId, gs.players);
          sendJson(ws, {
            type:              'choose_turn_recipient_prompt',
            eliminatedPlayerId: eliminatedId,
            eligibleTeammates:  eligibleTeammates.map((p) => ({
              playerId:    p.playerId,
              displayName: nameOf(p),
            })),
          });
        }
      }
    }
  }
}

/**
 * Handle a `choose_turn_recipient` message from an eliminated human player.
 *
 * Validates the choice and stores it in `gs.turnRecipients`. Any future call
 * to `_resolveValidTurn(gs, eliminatedPlayerId)` will prefer this recipient.
 *
 * @param {string} roomCode
 * @param {string} playerId - The eliminated player making the choice
 * @param {string} recipientId - The teammate they chose
 */
async function _handleChooseTurnRecipient(roomCode, playerId, recipientId) {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active') return;

  // Must be an eliminated player.
  if (!gs.eliminatedPlayerIds || !gs.eliminatedPlayerIds.has(playerId)) return;

  // Recipient must be a valid teammate with cards.
  const playerTeam    = getPlayerTeam(gs, playerId);
  const recipientTeam = getPlayerTeam(gs, recipientId);
  if (!playerTeam || playerTeam !== recipientTeam) return;
  if (getCardCount(gs, recipientId) === 0) return;

  const turnRecipients = new Map(gs.turnRecipients).set(playerId, recipientId);
  const stalled = gs.currentTurnPlayerId === playerId && getCardCount(gs, playerId) === 0;
  const next = stalled ? _resolveValidTurn({ ...gs, turnRecipients }, playerId) : gs.currentTurnPlayerId;
  await _commitDraft(gs, { turnRecipients, currentTurnPlayerId: next });

  if (stalled) {
    const recoveredTurn = next;
    if (recoveredTurn !== playerId) {
      console.warn(
        `[game-ws] Recovered stalled turn after recipient choice in room ${roomCode}: ` +
        `${playerId} -> ${recoveredTurn}`
      );

      // If a post-declaration timer is still active, resolve it immediately.
      if (_postDeclarationTimers.has(roomCode)) {
        cancelPostDeclarationTimer(roomCode);
        broadcastToGame(roomCode, {
          type:             'post_declaration_turn_selected',
          selectedPlayerId: recoveredTurn,
          chooserId:        playerId,
          reason:           'recipient_choice_recovery',
        });
      }

      broadcastStateUpdate(gs, new Set());
      cancelTurnTimer(roomCode);
      scheduleBotTurnIfNeeded(gs);
      scheduleTurnTimerIfNeeded(gs);
    } else {
      console.error(
        `[game-ws] Could not recover turn in room ${roomCode}: ` +
        `currentTurnPlayerId=${playerId} still has no cards`
      );
    }
  }
}

/**
 * Handle a `choose_next_turn` message from the current turn player after a
 * correct declaration.
 *
 * After a successful declaration the declaring team keeps the turn. The
 * current turn player (the declarant, or whoever `_resolveValidTurn` assigned)
 * may redirect the turn to any same-team teammate who still has cards while
 * the post-declaration choice is open.
 *
 * Validation:
 * - Game must be active.
 * - requesterId must be `gs.currentTurnPlayerId`.
 * - The post-declaration choice must be open.
 * - chosenPlayerId must be on the same team as the requester.
 * - chosenPlayerId must not be eliminated (has ≥1 card).
 *
 * On success:
 * - `gs.currentTurnPlayerId` is updated to `chosenPlayerId`.
 * - Updated `game_state` is broadcast to all clients.
 * - Any active turn timer is cancelled and restarted for the new player.
 *
 * @param {string} roomCode
 * @param {string} requesterId - The current turn player redirecting the turn
 * @param {string} chosenPlayerId - The teammate chosen to receive the turn
 * @param {WebSocket|null} ws
 */
async function _handleChooseNextTurn(roomCode, requesterId, chosenPlayerId, ws) {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active') return;
  if (_turnOnHold(gs, ws)) return;

  // Only the current turn player may redirect the turn.
  if (gs.currentTurnPlayerId !== requesterId) {
    console.warn(
      `[game-ws] Rejected choose_next_turn in room ${roomCode}: requester=${requesterId}, ` +
      `currentTurn=${gs.currentTurnPlayerId}, chosen=${chosenPlayerId}`
    );
    if (ws) sendJson(ws, { type: 'error', message: 'Not your turn', code: 'NOT_YOUR_TURN' });
    return;
  }

  const selection = _postDeclarationTimers.get(roomCode);
  if (!selection) {
    console.warn(`[game-ws] Rejected choose_next_turn in room ${roomCode}: requester=${requesterId}, chosen=${chosenPlayerId}, reason=CHOICE_CLOSED`);
    // Clients block Ask and Declare until this message answers their choice; an error does not unblock them.
    if (ws) sendJson(ws, { type: 'post_declaration_turn_selected', selectedPlayerId: requesterId, reason: 'choice_closed' });
    return;
  }

  // Chosen player must exist in the game.
  const requester = gs.players.find((p) => p.playerId === requesterId);
  const chosen    = gs.players.find((p) => p.playerId === chosenPlayerId);
  if (!requester || !chosen) {
    console.warn(
      `[game-ws] Rejected choose_next_turn in room ${roomCode}: requester=${requesterId}, chosen=${chosenPlayerId}, reason=PLAYER_NOT_FOUND`
    );
    if (ws) sendJson(ws, { type: 'error', message: 'Player not found', code: 'PLAYER_NOT_FOUND' });
    return;
  }

  // Must redirect within the same team.
  if (requester.teamId !== chosen.teamId) {
    console.warn(
      `[game-ws] Rejected choose_next_turn in room ${roomCode}: requester=${requesterId}, chosen=${chosenPlayerId}, reason=WRONG_TEAM`
    );
    if (ws) sendJson(ws, { type: 'error', message: 'Must choose a teammate', code: 'WRONG_TEAM' });
    return;
  }

  // Chosen player must still have cards (not eliminated).
  if ((gs.eliminatedPlayerIds && gs.eliminatedPlayerIds.has(chosenPlayerId)) ||
      !selection.eligiblePlayers.includes(chosenPlayerId) || getCardCount(gs, chosenPlayerId) === 0) {
    console.warn(
      `[game-ws] Rejected choose_next_turn in room ${roomCode}: requester=${requesterId}, chosen=${chosenPlayerId}, reason=TARGET_EMPTY_HAND`
    );
    if (ws) sendJson(ws, { type: 'error', message: 'Chosen player has no cards', code: 'TARGET_EMPTY_HAND' });
    return;
  }

  console.log(
    `[game-ws] Accepted choose_next_turn in room ${roomCode}: requester=${requesterId}, chosen=${chosenPlayerId}`
  );

  cancelTurnTimer(roomCode);
  await _commitDraft(gs, { currentTurnPlayerId: chosenPlayerId });

  // Broadcast updated game state so all clients immediately see the new turn.
  broadcastStateUpdate(gs, new Set());

  cancelPostDeclarationTimer(roomCode);
  broadcastToGame(roomCode, {
    type:             'post_declaration_turn_selected',
    selectedPlayerId: chosenPlayerId,
    chooserId:        requesterId,
    reason:           'player_choice',
  });

  scheduleBotTurnIfNeeded(gs);
  scheduleTurnTimerIfNeeded(gs);
}

/**
 * Execute a forced-failed declaration when the turn timer fires while a
 * connected human player has an incomplete card assignment.
 *
 * Awards the point to the opposing team unconditionally, removes all 6
 * half-suit cards from play, and broadcasts `declaration_result` with
 * `correct: false, timedOut: true`.
 *
 * Only called for CONNECTED players whose timer expired mid-declaration
 * (i.e. player is NOT in `_reconnectWindows`). Disconnected players in
 * the reconnect window fall through to the bot-completion path instead
 * (handled by the disconnect-midgame AC).
 *
 * @param {string} roomCode
 * @param {string} declarerId
 * @param {string} halfSuitId
 */
function _deliverRewards(gs, connections = getRoomConnections(gs.roomCode)) {
  const players = new Map([...connections].filter(([id,ws]) => gs.players.some(player => player.playerId === id)));
  if (!players.size) return;
  void deliverGuestReceipts(getSupabaseClient(), gameGeneration(gs), players, sendJson)
    .catch(() => console.warn('[rewards] Guest receipt delivery deferred to results recovery'));
}

async function _handleForcedFailedDeclaration(roomCode, declarerId, halfSuitId) {
  const gs = getGame(roomCode);
  if (!gs || gs.status !== 'active' || gs.currentTurnPlayerId !== declarerId || gs.declaredSuits.has(halfSuitId)) return;

  // Clear bot-controlled declaration tracking — forced failure resolves the declaration
  _botControlledDeclarations.delete(roomCode);
  // Cancel any active bot-declaration countdown (forced failure supersedes it)
  cancelBotDeclarationTimer(roomCode);
  cancelPostDeclarationTimer(roomCode);

  // All hands may change (6 cards removed)
  const draft = _moveDraft(gs);

  // Apply forced failure (mutates gs)
  const { winningTeam, newTurnPlayerId, newlyEliminated } = applyForcedFailedDeclaration(
    draft, declarerId, halfSuitId
  );

  // Update bot knowledge — cards are gone; no assignment to record
  updateKnowledgeAfterDeclaration(draft, halfSuitId, {}, false);
  updateTeamIntentAfterDeclaration(draft, halfSuitId);

  _assignEliminatedBots(draft, newlyEliminated ?? []);
  const changedHands = new Set(gs.players.filter(p =>
    getCardCount(gs, p.playerId) !== getCardCount(draft, p.playerId)).map(p => p.playerId));
  await _commitDraft(gs, draft);

  // compute eligible next-turn players AFTER cards are removed
  // (applyForcedFailedDeclaration has already mutated gs).
  const eligibleNextTurnPlayerIds = getEligibleNextTurnPlayers(gs);

  // Broadcast declaration result
  broadcastToViews(gs, view => ({
    type:                     'declaration_result',
    declarerId,
    halfSuitId,
    correct:                  false,
    timedOut:                 true,
    winningTeam,
    newTurnPlayerId,
    assignment:               null,
    lastMove:                 describeLastMove(gs, view),
    // IDs of all non-eliminated players with cards remaining,
    // ordered by seatIndex.
    eligibleNextTurnPlayerIds,
  }));

  // Broadcast updated state + personalized hands
  broadcastStateUpdate(gs, changedHands);

  // ── handle newly eliminated players ───────────────────────────
  _processNewlyEliminatedPlayers(gs, newlyEliminated ?? []);

  // Handle game over
  if (gs.status === 'completed') {
    console.log(
      `[game-ws] Game over: room=${roomCode}, winner=team${gs.winner || 'none'}, ` +
      `score=${gs.scores.team1}-${gs.scores.team2}, moves=${gs.moveHistory.length}`
    );
    _deliverRewards(gs);
    broadcastToGame(roomCode, {
      type:             'game_over',
      winner:           gs.winner,
      tiebreakerWinner: gs.tiebreakerWinner,
      scores:           { ...gs.scores },
    });
    clearDisconnectRoom(roomCode);
    clearRoomPartialSelections(roomCode);
    _openRematchVote(gs);
    return;
  }

  // Schedule next bot or human turn timer
  scheduleBotTurnIfNeeded(gs);
  scheduleTurnTimerIfNeeded(gs);
}

/**
 * Handle a declaration action.
 *
 * @param {string} roomCode
 * @param {string} declarerId
 * @param {string} halfSuitId
 * @param {Object} assignment - { [cardId]: playerId }
 * @param {import('ws').WebSocket|null} ws
 * @param {boolean} isBot
 */
async function _handleDeclare(roomCode, declarerId, halfSuitId, assignment, ws, isBot = false) {
  const gs = getGame(roomCode);
  if (!gs) {
    if (ws) sendJson(ws, { type: 'error', message: 'Game not found', code: 'GAME_NOT_FOUND' });
    return;
  }

  if (_turnOnHold(gs, ws)) return;
  const validation = validateDeclaration(gs, declarerId, halfSuitId, assignment);
  if (!validation.valid) {
    if (ws) sendJson(ws, { type: 'error', message: validation.error, code: validation.errorCode });
    return;
  }

  // Cancel human turn timer — valid action received
  cancelTurnTimer(roomCode);

  // Clear any stored partial selection and declaration selection (move is complete)
  clearPartialSelection(roomCode, declarerId);
  // Clear bot-controlled declaration tracking (if any) — declaration is resolved
  _botControlledDeclarations.delete(roomCode);
  // Cancel any active bot-declaration countdown (declaration is now executing)
  cancelBotDeclarationTimer(roomCode);
  cancelPostDeclarationTimer(roomCode);

  // All hands may change (cards get removed from everyone)
  const draft = _moveDraft(gs);

  // Apply declaration (mutates gs)
  const { correct, winningTeam, actualHolders, wrongAssignmentDiffs, newlyEliminated } =
    applyDeclaration(draft, declarerId, halfSuitId, assignment);

  // Update bot knowledge
  updateKnowledgeAfterDeclaration(draft, halfSuitId, assignment, correct);
  updateTeamIntentAfterDeclaration(draft, halfSuitId);

  _assignEliminatedBots(draft, newlyEliminated ?? []);
  const hardBotDeclaration = isBot && draft.botDifficulty === 'hard' &&
    draft.players.some(p => p.playerId === declarerId && p.isBot);
  if (hardBotDeclaration && correct && draft.status === 'active') {
    const recipient = chooseBotTurnRecipient(draft, declarerId, getEligibleNextTurnPlayers(draft));
    if (recipient) draft.currentTurnPlayerId = recipient;
  }
  const changedHands = new Set(gs.players.filter(p =>
    getCardCount(gs, p.playerId) !== getCardCount(draft, p.playerId)).map(p => p.playerId));
  await _commitDraft(gs, draft);

  // compute eligible next-turn players AFTER cards are removed
  // (applyDeclaration has already mutated gs — hands are updated, newly
  // eliminated players have been added to gs.eliminatedPlayerIds).
  const eligibleNextTurnPlayerIds = getEligibleNextTurnPlayers(gs);

  const opensNoChoice = correct && (hardBotDeclaration || (isBot &&
    !getTeamPlayers(gs, winningTeam).some((p) => !p.isBot && getCardCount(gs, p.playerId) > 0)));

  // Broadcast declaration result (always sent — correct or incorrect)
  broadcastToViews(gs, view => ({
    type:                     'declaration_result',
    declarerId,
    halfSuitId,
    correct,
    winningTeam,
    newTurnPlayerId: gs.currentTurnPlayerId,
    assignment,
    lastMove: describeLastMove(gs, view),
    // IDs of all non-eliminated players with cards remaining,
    // ordered by seatIndex. Includes declarant if they still hold cards.
    // Clients offer a turn choice whenever a correct result carries this list.
    ...(opensNoChoice ? {} : { eligibleNextTurnPlayerIds }),
  }));

  // On a failed declaration, also broadcast the detailed diff so clients can
  // highlight exactly which assignments were wrong and who actually held each card.
  if (!correct) {
    broadcastToViews(gs, view => ({
      type:                 'declarationFailed',
      declarerId,
      halfSuitId,
      winningTeam,
      assignment,
      wrongAssignmentDiffs, // [{ card, claimedPlayerId, actualPlayerId }, ...]
      actualHolders,        // { [cardId]: actualPlayerId } for all 6 half-suit cards
      lastMove:             describeLastMove(gs, view),
    }));
  }
  if (hardBotDeclaration && correct && gs.status === 'active') {
    broadcastToGame(roomCode, {
      type: 'post_declaration_turn_selected',
      selectedPlayerId: gs.currentTurnPlayerId,
      chooserId: declarerId,
      reason: 'bot_choice',
    });
  }

  // Broadcast updated state + personalized hands
  broadcastStateUpdate(gs, changedHands);

  // ── handle newly eliminated players ───────────────────────────
  _processNewlyEliminatedPlayers(gs, newlyEliminated ?? []);

  // Handle game over
  if (gs.status === 'completed') {
    console.log(
      `[game-ws] Game over: room=${roomCode}, winner=team${gs.winner || 'none'}, ` +
      `score=${gs.scores.team1}-${gs.scores.team2}, moves=${gs.moveHistory.length}`
    );
    _deliverRewards(gs);
    broadcastToGame(roomCode, {
      type:             'game_over',
      winner:           gs.winner,
      tiebreakerWinner: gs.tiebreakerWinner,
      scores:           { ...gs.scores },
    });

    // ── Clean up all pending disconnect timers and reclaim queue ──
    // Cancel any outstanding reconnect windows (avoids dangling setTimeout
    // references after the game completes).
    clearDisconnectRoom(roomCode);
    clearRoomPartialSelections(roomCode);

    _openRematchVote(gs);
    return;
  }

  // ── AC 28: Post-declaration turn-selection timer ──────────────
  // After a CORRECT declaration, give a human on the declaring team 30 seconds
  // to choose which eligible teammate takes the next turn.
  // If no one chooses within the window, the server picks a random eligible player.
  //
  // When a human declares: the declarer is the chooser (existing behaviour).
  // When a bot declares: a random human teammate becomes the chooser so human
  // players always retain control of turn selection. If no human teammates
  // exist (all-bot team), skip the timer and let bots proceed normally.
  //
  // Conditions for starting the timer:
  // 1. The declaration was correct (declaring team keeps the turn).
  // 2. The game is still active (not just ended by this declaration).
  // 3. There is at least one human on the declaring team (with cards).
  // 4. There are at least TWO eligible players on the declaring team.
  //    With only one survivor, there is no choice to make, so play should
  //    continue immediately instead of stalling behind a no-op timer.
  if (correct && gs.status === 'active' && !hardBotDeclaration) {
    const declaringPlayer = gs.players.find((p) => p.playerId === declarerId);
    if (declaringPlayer) {
      const eligiblePlayers = gs.players
        .filter((p) => p.teamId === declaringPlayer.teamId && getCardCount(gs, p.playerId) > 0)
        .map((p) => p.playerId);

      // Determine who gets the chooser role.
      // Human declarer → they choose. Bot declarer → a random human teammate.
      let chooserId = declarerId;
      if (isBot) {
        const humanTeammates = gs.players.filter(
          (p) => p.teamId === declaringPlayer.teamId && !p.isBot && getCardCount(gs, p.playerId) > 0
        );
        if (humanTeammates.length > 0) {
          chooserId = humanTeammates[Math.floor(Math.random() * humanTeammates.length)].playerId;
        } else {
          // All-bot team — no human to choose; skip the timer.
          chooserId = null;
        }
      }

      if (chooserId && eligiblePlayers.length > 1) {
        // Hand the turn to the human chooser so they can click a seat.
        if (gs.currentTurnPlayerId !== chooserId) await _commitDraft(gs, { currentTurnPlayerId: chooserId });
        broadcastStateUpdate(gs, new Set());
        startPostDeclarationTimer(roomCode, chooserId, eligiblePlayers);
        // Timer will schedule the next turn after selection (or on expiry).
        return;
      }

    }
  }

  // Schedule next bot or human turn timer as needed
  scheduleBotTurnIfNeeded(gs);
  scheduleTurnTimerIfNeeded(gs);
}

// ---------------------------------------------------------------------------
// Rematch vote handling
// ---------------------------------------------------------------------------

const _closingVote = new WeakSet();
const _rematchHostTimers = new WeakMap();
/** A host who reloads the results keeps the start button. */
const REMATCH_HOST_GRACE_MS = 10_000;

function _voteFrame({ players }, summary, { nameOf }) {
  // The seat gives the name, because clients get a vote row whole and must not see the seat's private fields.
  const names = new Map(players.map(seat => [seat.playerId, nameOf(seat)]));
  const playerVotes = summary.playerVotes.map(vote => ({ ...vote, displayName: names.get(vote.playerId) }));
  return { type: 'rematch_vote_update', ...summary, playerVotes };
}

function _broadcastVotes(gs, summary) {
  broadcastToViews(gs, view => _voteFrame(gs, summary, view));
}

/** Sends the games of this player again after their policy changed: to the whole table, or only to them. */
function _refreshViews(playerId, onlyTheirs) {
  for (const gs of _gamesOf(playerId)) {
    const summary = _closingVote.has(gs) ? null : getVoteSummary(gs.roomCode);
    if (onlyTheirs) {
      const ws = getConnection(gs.roomCode, playerId);
      sendJson(ws, { type: 'blocked_players', blockedPlayerIds: [...getPolicy(playerId).blocked] });
      sendStateUpdate(gs, playerId);
      if (summary) sendJson(ws, _voteFrame(gs, summary, viewFor(playerId, gs.players)));
    } else {
      broadcastStateUpdate(gs);
      if (summary) _broadcastVotes(gs, summary);
    }
  }
}

function _gamesOf(playerId) {
  return allGames().filter(({ players }) => players.some(seat => seat.playerId === playerId));
}

/** Every person's seat, also of those who left. Bots have no UUID. */
function _peopleIn({ players }) {
  return players.filter(({ playerId }) => isUuid(playerId));
}

live.register({
  refresh: _refreshViews,
  inUse: () => allGames().flatMap(_peopleIn).map(({ playerId }) => playerId),
  roomsOf: playerId => _gamesOf(playerId).map(gs => ({
    roomId: gs.roomId, roomCode: gs.roomCode,
    players: _peopleIn(gs).map(({ playerId: id, displayName, isGuest, agreed, adult }) => ({ playerId: id, displayName, isGuest, agreed, adult })),
  })),
  suspend: playerId => _forEachGame(playerId, _endRefusedSeat),
  clean: playerId => _forEachGame(playerId, _cleanSeat),
});

async function _forEachGame(playerId, change) {
  const results = await Promise.all(_gamesOf(playerId).map(gs => change(gs, playerId)));
  return results.every(Boolean);
}

/** Gives the seat of a player who may not play to a bot for good, as if they had left. False when that is not saved. */
async function _endRefusedSeat(gs, playerId) {
  const refusal = returningSeatRefusal(playerId);
  if (!refusal) return true;
  const { roomCode } = gs;
  const ws = getConnection(roomCode, playerId);
  // Before the socket closes, because its close would hold the seat.
  removeConnection(roomCode, playerId);
  if (ws) closeRefused(ws, refusal);
  if (gs.status === 'active') await _abandonSeat(roomCode, playerId);
  // Not an else, because the game can have ended before this seat's turn to be saved.
  if (gs.status === 'completed') {
    _watchRematchHost(gs);
    _releaseIdleResults(gs);
  }
  return gs.status !== 'active' || gs.players.some(seat => seat.playerId === playerId && seat.abandoned === true);
}

const _saveCleanSeats = _serializeAction(async (roomCode) => {
  const gs = getGame(roomCode);
  if (!gs) return true;
  gs.players = gs.players.map(withAllowedLines);
  renameSeats(gs, _allowedSeatName);
  broadcastStateUpdate(gs);
  if (gs.status === 'active') await persistGameState(gs, getSupabaseClient());
  return true;
});

function _allowedSeatName({ playerId, displayName }) {
  return allowedName(playerId, displayName);
}

/** Takes removed names and lines off the seat, so that no later save has them. False when that is not saved. */
async function _cleanSeat(gs, playerId) {
  const seat = gs.players.find(player => player.playerId === playerId);
  const isClean = isDeepStrictEqual(seat, { ...withAllowedLines(seat), displayName: _allowedSeatName(seat) });
  return isClean || Boolean(await _saveCleanSeats(gs.roomCode));
}

/** Brings a game that has just come to memory up to date with what a moderator did on the way. */
function _applyPolicies(gs) {
  // Later, so that whoever brought it is at the table and has its first frames.
  setImmediate(async () => {
    try {
      for (const { playerId } of _peopleIn(gs)) {
        if (getGame(gs.roomCode) !== gs) return;
        await _endRefusedSeat(gs, playerId);
        await _cleanSeat(gs, playerId);
      }
    } catch (error) {
      console.error('[game-ws] Could not apply the policies of players:', error.message);
    }
  });
}

/** Gives the start of an approved rematch to a player at the table when the host stays away. */
function _watchRematchHost(gs) {
  const { roomCode } = gs;
  const hostAway = () => getGame(roomCode) === gs && getVoteSummary(roomCode)?.majorityReached && !getConnection(roomCode, gs.hostPlayerId);
  if (!hostAway()) {
    clearTimeout(_rematchHostTimers.get(gs));
    _rematchHostTimers.delete(gs);
    return;
  }
  if (_rematchHostTimers.has(gs)) return;
  _rematchHostTimers.set(gs, setTimeout(() => {
    _rematchHostTimers.delete(gs);
    if (!hostAway() || _startingRooms.has(roomCode)) return;
    const { votes } = getVoteSummary(roomCode);
    const present = gs.players.filter(player => getConnection(roomCode, player.playerId)?.readyState === 1);
    const next = present.find(player => votes[player.playerId]) ?? present[0];
    if (!next) return;
    gs.hostPlayerId = next.playerId;
    _broadcastVotes(gs, setRematchHost(roomCode, next.playerId));
  }, REMATCH_HOST_GRACE_MS).unref());
}

/** Drops a finished game nobody is reading; the next visitor reloads it from its saved snapshot. */
function _releaseIdleResults(gs) {
  if (gs?.status !== 'completed' || _startingRooms.has(gs.roomCode)) return;
  if (getGame(gs.roomCode) !== gs || getRoomConnections(gs.roomCode).size) return;
  // A running ballot still has a deadline to enforce, and its timeout does this cleanup.
  if (hasRematch(gs.roomCode) && !gs.rematchWindow?.approvedVotes) return;
  clearRematch(gs.roomCode);
  deleteGame(gs.roomCode);
}

function _openRematchVote(gs) {
  const window = gs.rematchWindow;
  if (gs.status !== 'completed' || getGame(gs.roomCode) !== gs || hasRematch(gs.roomCode)) return;
  if (window && !window.approvedVotes && window.expiresAt <= Date.now()) return;
  const players = gs.players.map(player => ({ ...player, isBot: _isBotSeat(player) }));
  const summary = initRematch(gs.roomCode, players, _handleRematchTimeout, {
    hostPlayerId: gs.hostPlayerId,
    botDifficulty: gs.botDifficulty,
    roomId: gs.roomId, variant: gs.variant, playerCount: gs.playerCount, ...window,
  });
  _broadcastVotes(gs, summary);
}

/**
 * Called when the three-minute rematch vote window expires without a majority yes.
 * Broadcasts `rematch_declined` (so the vote panel can show the timeout reason),
 * cleans up all in-memory room state (game, partial selections, disconnect queue),
 * and then emits `room_dissolved` after a 3-second grace period so clients can
 * display the dissolution notice and navigate away.
 *
 * @param {string} roomCode
 */
function _handleRematchTimeout(roomCode) {
  console.log(`[game-ws] Rematch vote timed out for room ${roomCode} — dissolving room`);

  // Step 1: notify clients the vote was declined so the vote panel can switch
  // to a 'timed out' message before the room-dissolved overlay appears.
  broadcastToGame(roomCode, { type: 'rematch_declined', reason: 'timeout' });

  // Step 2: clean up all in-memory state for this room immediately.
  // The DB room status is already 'completed' (set by persistGameState at game
  // end), so no extra DB write is needed here.
  deleteGame(roomCode);
  clearRoomPartialSelections(roomCode);
  clearDisconnectRoom(roomCode);
  clearPendingRematchSettings(roomCode);
  clearBlocklistRoom(roomCode);

  // Step 3: after a short grace period, emit the final room_dissolved event so
  // clients display the dissolution notice and can navigate away.
  setTimeout(() => {
    broadcastToGame(roomCode, { type: 'room_dissolved', reason: 'timeout' });
  }, 3000);
}

// ---------------------------------------------------------------------------
// Rematch gathering countdown
// ---------------------------------------------------------------------------

/**
 * Build the current gathering summary object for a room.
 * Returns null if no gathering is active.
 *
 * @param {string} roomCode
 * @returns {{
 * roomCode: string,
 * expiresAt: number,
 * durationMs: number,
 * reconnectedCount: number,
 * totalCount: number,
 * reconnectedPlayerIds: string[],
 * pendingPlayerIds: string[],
 * }|null}
 */
function _getGatheringSummary(roomCode) {
  const code  = roomCode.toUpperCase();
  const state = _rematchGatheringState.get(code);
  if (!state) return null;

  const reconnectedPlayerIds = Array.from(state.reconnectedIds);
  const pendingPlayerIds     = state.expectedPlayerIds.filter(
    (id) => !state.reconnectedIds.has(id),
  );

  return {
    roomCode:            code,
    expiresAt:           state.expiresAt,
    durationMs:          state.durationMs,
    reconnectedCount:    reconnectedPlayerIds.length,
    totalCount:          state.expectedPlayerIds.length,
    reconnectedPlayerIds,
    pendingPlayerIds,
  };
}

/**
 * Cancel the gathering countdown for a room, clearing all timers.
 * Safe to call even when no gathering is active.
 *
 * @param {string} roomCode
 */
function _cancelRematchGathering(roomCode) {
  const code  = roomCode.toUpperCase();
  const state = _rematchGatheringState.get(code);
  if (!state) return;
  if (state.timerId) clearTimeout(state.timerId);
  if (state.tickId)  clearInterval(state.tickId);
  _rematchGatheringState.delete(code);
}

/**
 * Clear ALL active rematch-gathering countdowns.
 * Used in tests to reset module state.
 */
function _clearAllRematchGatherings() {
  for (const state of _rematchGatheringState.values()) {
    if (state.timerId) clearTimeout(state.timerId);
    if (state.tickId)  clearInterval(state.tickId);
  }
  _rematchGatheringState.clear();
}

/**
 * Start the 30-second gathering countdown after a rematch vote reaches majority.
 *
 * Broadcasts `rematch_gathering` immediately, then every TIMER_TICK_INTERVAL_MS.
 * When a player rejoins the room WS server, roomSocketServer calls
 * `notifyRematchPlayerJoined` which updates the reconnected set and re-broadcasts.
 *
 * On expiry the state is cleaned up and a final broadcast goes out with
 * `expired: true`. The room lobby's auto-start logic proceeds independently.
 *
 * @param {string} roomCode
 * @param {Array} players — full player list from the finished GameState
 */
function _startRematchGatheringCountdown(roomCode, players) {
  const code = roomCode.toUpperCase();

  // Guard: cancel any pre-existing gathering.
  _cancelRematchGathering(code);

  // Only track human (non-bot) players — bots are always "present".
  const expectedPlayerIds = (players || [])
    .filter((p) => !p.isBot)
    .map((p) => p.playerId);

  if (expectedPlayerIds.length === 0) {
    console.log(`[game-ws] rematch_gathering: room ${code} has no human players; skipping countdown.`);
    return;
  }

  const durationMs = REMATCH_GATHER_TIMEOUT_MS;
  const expiresAt  = Date.now() + durationMs;

  const broadcastGathering = (legacyOnly = false) => {
    const s = _getGatheringSummary(code);
    if (!s) return;
    broadcastToGame(code, { type: 'rematch_gathering', ...s }, undefined, legacyOnly);
  };

  const tickId = setInterval(() => broadcastGathering(true), TIMER_TICK_INTERVAL_MS);

  const timerId = setTimeout(() => {
    clearInterval(tickId);
    const finalSummary = _getGatheringSummary(code);
    _rematchGatheringState.delete(code);
    if (finalSummary) {
      broadcastToGame(code, { type: 'rematch_gathering', ...finalSummary, expired: true });
    }
    console.log(
      `[game-ws] rematch_gathering: 30s expired for room ${code}. ` +
      `${finalSummary?.reconnectedCount ?? 0}/${finalSummary?.totalCount ?? 0} back.`,
    );
  }, durationMs);

  _rematchGatheringState.set(code, {
    expectedPlayerIds,
    reconnectedIds: new Set(),
    timerId,
    tickId,
    expiresAt,
    durationMs,
  });

  console.log(
    `[game-ws] rematch_gathering: 30s countdown started for room ${code} ` +
    `(${expectedPlayerIds.length} human(s) expected).`,
  );

  broadcastGathering();
}

/**
 * Notify the gathering countdown that a player has rejoined the room lobby.
 *
 * Called by roomSocketServer when a player connects to /ws/room/<CODE>
 * while a rematch gathering is active for that room.
 *
 * If all expected players have rejoined, the gathering timer is cancelled
 * early and a final broadcast is sent with `allRejoined: true`.
 *
 * @param {string} roomCode
 * @param {string} playerId — the userId from the room socket connection
 * @param {string} [previousGuestId] verified guest seat claimed on this join
 */
function notifyRematchPlayerJoined(roomCode, playerId, previousGuestId) {
  const code  = roomCode.toUpperCase();
  const state = _rematchGatheringState.get(code);
  if (!state) return;

  if (previousGuestId && state.expectedPlayerIds.includes(previousGuestId)) {
    state.expectedPlayerIds = [...new Set(state.expectedPlayerIds.map(
      id => id === previousGuestId ? playerId : id,
    ))];
    state.reconnectedIds.delete(previousGuestId);
  }
  if (!state.expectedPlayerIds.includes(playerId)) return;

  state.reconnectedIds.add(playerId);

  const summary = _getGatheringSummary(code);
  if (!summary) return;

  if (summary.pendingPlayerIds.length === 0) {
    _cancelRematchGathering(code);
    broadcastToGame(code, {
      type:        'rematch_gathering',
      ...summary,
      allRejoined: true,
      expired:     false,
    });
    console.log(
      `[game-ws] rematch_gathering: all ${summary.totalCount} player(s) rejoined room ${code} — early completion.`,
    );
    return;
  }

  broadcastToGame(code, { type: 'rematch_gathering', ...summary });
  console.log(
    `[game-ws] rematch_gathering: "${playerId}" rejoined ${code} (${summary.reconnectedCount}/${summary.totalCount}).`,
  );
}

/**
 * Handle a `rematch_vote` message from a human player.
 * Stores the final ballot before allowing the host to start a new deal.
 *
 * @param {string} roomCode
 * @param {string} playerId
 * @param {boolean} vote
 * @param {import('ws').WebSocket|null} ws
 */
async function handleRematchVote(roomCode, playerId, vote, ws) {
  const gs = getGame(roomCode);
  if (_closingVote.has(gs)) return;
  if (!hasRematch(roomCode)) {
    if (ws) sendJson(ws, { type: 'error', message: 'No active rematch vote', code: 'NO_REMATCH_VOTE' });
    return;
  }

  if (getVoteSummary(roomCode)?.majorityReached) return;
  const summary = castVote(roomCode, playerId, vote);
  if (!summary) {
    if (ws) sendJson(ws, { type: 'error', message: 'Could not cast vote', code: 'VOTE_FAILED' });
    return;
  }

  if ((summary.majorityReached || summary.majorityDeclined) && gs?.rematchWindow) {
    _closingVote.add(gs);
    try {
      const args = { p_room_id: gs.roomId, p_round_id: summary.roundId };
      const result = summary.majorityReached
        ? await getSupabaseClient().rpc('approve_game_rematch', { ...args, p_votes: summary.votes })
        : await getSupabaseClient().rpc('close_game_rematch', args);
      if (result.error || result.data === false) throw result.error ?? new Error('Rematch window changed');
      if (getGame(roomCode) !== gs || getVoteSummary(roomCode)?.roundId !== summary.roundId) return;
      if (summary.majorityReached) gs.rematchWindow.approvedVotes = summary.votes;
      else delete gs.rematchWindow;
    } catch (err) {
      console.error('[game-ws] Failed to confirm rematch vote:', err.message);
      if (getGame(roomCode) === gs) {
        clearRematch(roomCode);
        _evictForRecovery(roomCode, gs);
      }
      return;
    } finally {
      _closingVote.delete(gs);
    }
  }

  // Broadcast updated tally to everyone in the game
  _broadcastVotes(gs, summary);

  if (summary.majorityReached && gs) {
    _watchRematchHost(gs);
    _releaseIdleResults(gs);
  }
  if (summary.majorityDeclined) {
    clearRematch(roomCode);
    clearPendingRematchSettings(roomCode);
    // Clean up all in-memory state for this room — game is not continuing.
    deleteGame(roomCode);
    clearRoomPartialSelections(roomCode);
    clearDisconnectRoom(roomCode);
    clearBlocklistRoom(roomCode);
    broadcastToGame(roomCode, { type: 'rematch_declined', reason: 'majority_no' });
    // Broadcast room_dissolved after a short delay so clients can read the decline
    // reason before seeing the final dissolution notice.
    setTimeout(() => {
      broadcastToGame(roomCode, { type: 'room_dissolved', reason: 'majority_no' });
    }, 3000);
  }
}

/** The same seats and teams again, with a new bot for every player who left for good or may not play. */
function _rematchSeats(players, playerCount) {
  const staying = players.filter(p => !p.abandoned && (_isBotSeat(p) || !newSeatRefusal(p.playerId)));
  const taken = new Map(staying.map(p => [p.seatIndex, p]));
  const newBots = new Map(fillWithBots(playerCount, taken).map(bot => [bot.seatIndex, bot]));
  return players.map(p => newBots.has(p.seatIndex) ? { ...newBots.get(p.seatIndex), teamId: p.teamId } : {
    seatIndex:   p.seatIndex,
    playerId:    p.playerId,
    displayName: _allowedSeatName(p),
    avatarId:    p.avatarId ?? null,
    teamId:      p.teamId,
    isBot:       _isBotSeat(p),
    isGuest:     p.isGuest,
    ...(p.guestRecoveryKey ? { guestRecoveryKey: p.guestRecoveryKey } : {}),
  });
}

async function handleRematchInitiate(roomCode, playerId, roundId, ws) {
  const summary = getVoteSummary(roomCode);
  if (!summary?.majorityReached || summary.roundId !== roundId || _closingVote.has(getGame(roomCode))) {
    sendJson(ws, { type: 'error', code: 'REMATCH_NOT_READY', message: 'The rematch needs a majority vote.' });
    return;
  }
  if (summary.hostPlayerId !== playerId) {
    sendJson(ws, { type: 'error', code: 'HOST_ONLY', message: 'Only the host can start the game' });
    return;
  }
  if (_startingRooms.has(roomCode)) return;
  // A rematch cannot start without its host. Once this socket is closed, the start goes to another player.
  const hostRefusal = newSeatRefusal(playerId);
  if (hostRefusal) {
    closeRefused(ws, hostRefusal);
    return;
  }
  const config = getRematchGameConfig(roomCode);

  // Build the seat list. Prefer the config from the rematch store (captured
  // at game-over time) and fall back to the live game state if needed.
  const finishedGs = getGame(roomCode);
  const sourcePlayers = config?.players ?? finishedGs?.players ?? [];

  const rematchRoomId      = config?.roomId      ?? finishedGs?.roomId;
  const rematchVariant     = config?.variant     ?? finishedGs?.variant;
  const rematchPlayerCount = config?.playerCount ?? finishedGs?.playerCount;
  const seats = _rematchSeats(sourcePlayers, rematchPlayerCount);

  if (!finishedGs || !rematchRoomId || !rematchVariant || !rematchPlayerCount || seats.length === 0) {
    console.error(
      `[game-ws] Cannot create rematch game for room ${roomCode}: ` +
      `missing config (roomId=${rematchRoomId}, variant=${rematchVariant}, ` +
      `playerCount=${rematchPlayerCount}, seats=${seats.length})`
    );
    broadcastToGame(roomCode, { type: 'rematch_declined', reason: 'room_unavailable' });
    return;
  }

  _startingRooms.add(roomCode);
  const supabase = getSupabaseClient();
  let claimed = false;
  try {
    const host = finishedGs.players.find(player => player.playerId === playerId);
    claimed = await _claimRoomStart(supabase, roomCode, 'completed', 'game_generation', gameGeneration(finishedGs), hostColumns(playerId, host.isGuest));
    if (getGame(roomCode) !== finishedGs) {
      if (claimed) await _releaseFailedStart(supabase, roomCode, claimed.game_start_id, 'completed');
      return;
    }
    if (!claimed) {
      clearRematch(roomCode);
      broadcastToGame(roomCode, { type: 'rematch_declined', reason: 'room_unavailable' });
      return;
    }
    const preferredSeats = await rematchPreferences(supabase, seats, summary.roundId);
    // The host may have left or reconnected while the claim and avatar choices were read.
    const hostWs = getConnection(roomCode, playerId);
    if (getVoteSummary(roomCode)?.hostPlayerId !== playerId || hostWs?.readyState !== 1) {
      await _releaseFailedStart(supabase, roomCode, claimed.game_start_id, 'completed');
      sendJson(hostWs, { type: 'error', code: 'HOST_ONLY', message: 'Only the host can start the game' });
      return;
    }
    const lateRefusal = newSeatRefusal(playerId);
    if (lateRefusal) {
      await _releaseFailedStart(supabase, roomCode, claimed.game_start_id, 'completed');
      closeRefused(hostWs, lateRefusal);
      return;
    }
    ws = hostWs;
    clearRoomPartialSelections(roomCode);
    clearDisconnectRoom(roomCode);
    // Spin up a new game instance with the same team assignments and seat
    // positions — cards are freshly dealt but player identities, teams, and
    // seat indices are preserved exactly.
    const newGs = await startGame({
      roomCode,
      hostPlayerId: finishedGs.hostPlayerId,
      roomId:      rematchRoomId,
      generation:  claimed.game_start_id,
      variant:     rematchVariant,
      botDifficulty: config?.botDifficulty ?? finishedGs.botDifficulty,
      memoryHintsEnabled: claimed.memory_hints_enabled,
      voiceEnabled: finishedGs?.voiceEnabled === true && claimed.voice_enabled === true,
      playerCount: rematchPlayerCount,
      // Again, because a player can be refused while the claim is on its way.
      seats: _rematchSeats(preferredSeats, rematchPlayerCount),
    }, supabase);

    console.log(
      `[game-ws] Rematch game created for room ${roomCode} — ` +
      `${seats.length} players, variant=${rematchVariant}`
    );

    clearRematch(roomCode);

    // ── Broadcast rematch_starting to ALL connections ─────────────────────
    // Signals that a new game has been spun up; clients should clear the
    // post-game screen and prepare for the incoming game_init messages.
    broadcastToGame(roomCode, { type: 'rematch_starting', roomCode });

    // ── Send personalised game_init to every connected player ───
    // We reuse the existing open connections — no page reload required.
    const connections = getRoomConnections(roomCode);
    for (const [pid, connWs] of connections) {
      const refusal = newSeatRefusal(pid);
      if (newGs.players.some(player => player.playerId === pid)) sendGameInit(newGs, pid, connWs);
      else if (refusal) closeRefused(connWs, refusal);
      else closeWithNotice(connWs, 4003, 'Player not in game');
    }

    // Schedule bot turns and the first human turn timer for the new game.
    scheduleBotTurnIfNeeded(newGs);
    scheduleTurnTimerIfNeeded(newGs);
  } catch (err) {
    if (claimed) {
      await _releaseFailedStart(supabase, roomCode, claimed.game_start_id, 'completed');
      if (getGame(roomCode) === finishedGs) {
        clearRematch(roomCode);
        _evictForRecovery(roomCode, finishedGs);
      }
    }
    console.error('[game-ws] Failed to create rematch game:', err.message);
    if (ws) sendJson(ws, { type: 'error', code: 'REMATCH_START_FAILED', message: 'Could not start the rematch.' });
  } finally {
    _startingRooms.delete(roomCode);
    _releaseIdleResults(finishedGs);
  }
}

// ---------------------------------------------------------------------------
// Game creation (called from lobby when game starts)
// ---------------------------------------------------------------------------

/**
 * Create and store a new game from a lobby seat snapshot.
 * Starts a game after the room has been claimed.
 *
 * @param {{
 * roomCode: string,
 * roomId: string,
 * variant: string,
 * playerCount: number,
 * seats: Array<Object>,
 * }} options
 * @returns {Object} The created GameState
 */
function createGame(options) {
  return _registerGame(options, createGameState(options));
}

const _openingDeals = new Set();

function _applyCapturedTaunts(gs, recordings) {
  if (getGame(gs.roomCode) !== gs || !recordings) return;
  let changed = false;
  for (const { playerId, avatarId, customTaunts } of recordings.map(withAllowedLines)) {
    const player = gs.players.find(p => p.playerId === playerId && p.avatarId === avatarId);
    if (!player || player.isGuest || player.customTaunts || !customTaunts) continue;
    player.customTaunts = customTaunts;
    changed = true;
  }
  if (changed) broadcastStateUpdate(gs, undefined, 'game_players');
}

async function _loadOpeningTaunts(gs, db) {
  const seats = await loadGameTaunts(gs.players.filter(player => !player.customTaunts), db);
  if (getGame(gs.roomCode) !== gs || gs.status !== 'active') return;
  const recordings = seats.filter(seat => seat.customTaunts).map(({ playerId, avatarId, customTaunts }) =>
    ({ playerId, avatarId, customTaunts }));
  if (!recordings.length) return;
  const { data, error } = await db.rpc('capture_game_taunts', {
    p_room_id: gs.roomId, p_generation: gameGeneration(gs), p_recordings: recordings,
  }).abortSignal(AbortSignal.timeout(10_000));
  if (error) throw error;
  if (gs.status === 'active') _applyCapturedTaunts(gs, data);
}

async function _restoreCapturedTaunts(gs, db) {
  for (let attempt = 1; getGame(gs.roomCode) === gs; attempt++) {
    const { data, error, status } = await db.from('game_taunt_snapshots').select('recordings')
      .eq('room_id', gs.roomId).eq('generation', gameGeneration(gs)).abortSignal(AbortSignal.timeout(10_000)).maybeSingle();
    if (!error) {
      _applyCapturedTaunts(gs, data?.recordings);
      return;
    }
    if (getGame(gs.roomCode) !== gs) return;
    const transient = status === 0 || status === 408 || status === 429 || status >= 500;
    if (!transient || attempt === 3) throw error;
    await new Promise(resolve => setTimeout(resolve, attempt * 1000).unref());
  }
}

/** Notes on the seat what this player answered, because a restart forgets a guest's answer. */
function _withAnswerFlags(seat) {
  if (seat.isBot) return seat;
  const policy = getPolicy(seat.playerId);
  return { ...seat, agreed: !seatRefusal({ ...policy, restrictions: {} }), adult: isAdult(policy) };
}

async function startGame(options, db) {
  const { roomCode, hostPlayerId } = options;
  const seats = options.seats.map(_withAnswerFlags);
  // Only the host can start a rematch, so a dealt roster with people in it must seat the host.
  if (hostPlayerId && seats.some(seat => !seat.isBot) && !seats.some(seat => seat.playerId === hostPlayerId)) {
    throw new Error('The host is not seated in this roster');
  }
  if (_openingDeals.has(roomCode)) throw new Error('Another deal is already being saved');
  _openingDeals.add(roomCode);
  const release = live.holdPlayers(seats.map(({ playerId }) => playerId));
  try {
    const gs = await _saveOpeningDeal({ ...options, seats }, db);
    recordRoomPlayers(db, gs, _peopleIn(gs));
    void _loadOpeningTaunts(gs, db).catch(error => console.warn('[game-ws] Could not load custom taunts:', error.message));
    _applyPolicies(gs);
    return gs;
  } finally {
    _openingDeals.delete(roomCode);
    release();
  }
}

async function _saveOpeningDeal(options, db) {
  const seats = options.seats.some(seat => isRewardAvatar(seat.avatarId)) ? await validateGameAvatars(db, options.seats) : options.seats;
  const gs = createGameState({ ...options, seats });
  const previous = getGame(options.roomCode);
  try {
    await persistGameState(gs, db);
  } catch {
    try {
      // A lost reply can leave this exact deal committed.
      await persistGameState(gs, db);
    } catch (saveError) {
      const room = await _readOpeningDeal(options.roomId, options.generation, db);
      if (room?.game_generation === options.generation && room.status === 'in_progress') {
        const saved = restoreGameState(readGameSnapshot(room), options.roomCode, options.roomId);
        return _registerGame(options, saved);
      }
      if (room?.status === 'in_progress') _evictForRecovery(options.roomCode, previous);
      throw saveError;
    }
  }
  return _registerGame(options, gs);
}

async function _readOpeningDeal(roomId, generation, db) {
  let delay = 1000;
  for (;;) {
    try {
      const { data, error } = await db.from('rooms').select(`status,game_start_id,is_matchmaking,legacy_public_code,${GAME_SNAPSHOT_FIELDS}`)
        .eq('id', roomId).abortSignal(AbortSignal.timeout(10_000)).maybeSingle();
      if (error) throw error;
      if (data?.status === 'starting' && data.game_start_id === generation) {
        await settleStartClaim(db, { ...data, id: roomId });
        continue;
      }
      return data;
    } catch (err) {
      // A lost read cannot tell the lobby whether to announce this deal or release its claim.
      console.warn('[game-start] Retrying opening checkpoint confirmation:', roomId, err.message);
      await new Promise(resolve => setTimeout(resolve, delay).unref?.());
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

function _registerGame(options, gs) {
  _cancelRoomReconnectTimers(options.roomCode);
  setGame(options.roomCode, gs);
  for (const player of gs.players) {
    // Saved with the game, so stats can leave out a player who never came to it.
    if (!player.isBot && !getConnection(options.roomCode, player.playerId)) player.neverJoined = true;
  }
  _holdAbsentSeats(gs);

  const humanCount = Array.isArray(options.seats)
    ? options.seats.filter((s) => !s.isBot).length : 0;
  const botCount = (options.playerCount || 0) - humanCount;
  console.log(
    `[game-ws] Game created: room=${options.roomCode}, players=${humanCount} humans + ${botCount} bots, variant=${options.variant}`
  );

  return gs;
}

/**
 * Recover a game from Supabase snapshot after a server crash.
 * @param {string} roomCode
 * @param {string} roomId
 * @param {Object} snapshot
 * @returns {Object} Restored GameState
 */
function recoverGame(roomCode, roomId, snapshot, seatNames, db) {
  if (_openingDeals.has(roomCode)) throw new Error('Opening deal is still being confirmed');
  const gs = restoreGameState(snapshot, roomCode, roomId, seatNames);
  gs.players = gs.players.map(withAllowedLines);
  setGame(roomCode, gs);
  if (db && snapshot.gameCursor && gs.players.some(p => !p.isGuest && isUuid(p.playerId) && !p.customTaunts)) {
    void _restoreCapturedTaunts(gs, db).catch(error => console.warn('[game-ws] Could not restore custom taunts:', error.message));
  }
  if (gs.status === 'active') {
    _holdAbsentSeats(gs);
    scheduleBotTurnIfNeeded(gs);
    scheduleTurnTimerIfNeeded(gs);
  }
  console.log(`[game-ws] Recovered game state for room ${roomCode} from Supabase`);
  return gs;
}

const _pendingRecoveries = new Map();

function _admitReturningSeat(ws, roomCode, players, playerId, recoveryKey) {
  const seat = findPlayerSeat(players, playerId, recoveryKey);
  const refusal = seat && returningSeatRefusal(seat.playerId);
  if (refusal) {
    // Without the player's ID, because the code can tell an age.
    console.warn(`[game-ws] Refusing a player in room ${roomCode}: ${refusal.code}`);
    closeRefused(ws, refusal);
    return;
  }
  if (seat?.abandoned) {
    closeWithNotice(ws, 4014, 'You abandoned this game');
    return;
  }
  if (!seat) {
    console.warn(
      `[game-ws] Rejecting non-member player connection for room ${roomCode}: ` +
      `playerId=${playerId}, guestRecoveryKey=${Boolean(recoveryKey)}`
    );
    sendJson(ws, { type: 'error', code: 'PLAYER_NOT_IN_GAME', message: 'You are not a player in this game' });
    closeWithNotice(ws, 4003, 'Player not in game');
    return;
  }
  return seat;
}

/** An answer from a seat is as old as its game, so that one the guest gave since then wins. */
function _seatAnswer({ status, startedAt }, { isGuest, agreed, adult }) {
  // An account's own answer is in the database, where a moderator can clear it. A finished game holds no ages.
  if (status !== 'active' || !isGuest || !agreed) return undefined;
  return { ageGroup: adult ? 'adult' : '13_to_17', rulesVersion: RULES_VERSION, answeredAt: startedAt };
}

async function _recoverSavedGame(db, roomCode, roomId, snapshot) {
  if (_openingDeals.has(roomCode)) throw new Error('Opening deal is still being confirmed');
  if (_pendingRecoveries.has(roomCode)) return _pendingRecoveries.get(roomCode);
  const release = live.holdPlayers(snapshot.players.map(({ playerId }) => playerId));
  const checks = loadPolicies(db, snapshot.players.map(seat => ({ playerId: seat.playerId, answer: _seatAnswer(snapshot, seat) })));
  const recovery = Promise.all([getPublicSeatNames(db, snapshot.players), checks])
    .then(async ([seatNames]) => {
      // The checkpoint below replaces the saved game, so a removed line has to be out of it by then.
      snapshot.players = snapshot.players.map(withAllowedLines);
      if (snapshot.status !== 'active') return recoverGame(roomCode, roomId, snapshot, seatNames, db);
      snapshot.players = snapshot.players.map(player =>
        player.isBot && !player.botReplacedAt && !_isBotSeat(player) ? { ...player, isBot: false } : player);
      const saved = await checkpointRecoveredGame(db, roomId, snapshot);
      const gs = recoverGame(roomCode, roomId, saved, seatNames, db);
      _applyPolicies(gs);
      return gs;
    })
    .finally(() => {
      _pendingRecoveries.delete(roomCode);
      release();
    });
  _pendingRecoveries.set(roomCode, recovery);
  return recovery;
}

// ---------------------------------------------------------------------------
// WebSocket server factory
// ---------------------------------------------------------------------------

/**
 * Attach the game WebSocket server to the HTTP server.
 * Listens at /ws/game/<ROOMCODE>?token=<bearer>.
 *
 * @param {import('http').Server} httpServer
 * @returns {import('ws').WebSocketServer}
 */
function attachGameSocketServer(httpServer) {
  let nextAdmission = 0;
  const admissionOrders = new WeakMap();
  const wss = attachSocketRoute(httpServer, GAME_SOCKET_PATH, _connect);

  const heartbeatTimer = setInterval(() => _broadcastHeartbeat(wss), HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();
  wss.on('close', () => clearInterval(heartbeatTimer));

  async function _connect(ws, req) {
    sendJson(ws, { type: 'heartbeat' });
    const parsed         = url.parse(req.url || '', true);
    const match          = parsed.pathname.match(GAME_SOCKET_PATH);
    const roomCode       = match ? match[1].toUpperCase() : null;
    const token          = typeof parsed.query.token === 'string' ? parsed.query.token : null;
    if (rejectSpectatorConnection(ws, parsed.query)) return;
    const guestRecoveryKey =
      typeof parsed.query.guestRecoveryKey === 'string' ? parsed.query.guestRecoveryKey : null;

    // Validate room code format
    if (!roomCode || !/^[A-Z0-9]{6}$/.test(roomCode)) {
      sendJson(ws, { type: 'error', code: 'INVALID_ROOM_CODE', message: 'Invalid room code' });
      closeWithNotice(ws, 4000, 'Invalid room code');
      return;
    }

    const admissionOrder = ++nextAdmission;
    let user;
    try {
      user = await resolveUser(token, ws);
    } catch {
      if (ws.readyState === 1) closeWithNotice(ws, 4500, 'Could not verify session');
      return;
    }
    if (ws.readyState !== 1) return;

    if (!user && guestRecoveryKey) {
      // Token expired (e.g. server restarted, in-memory guest session lost)
      // but the client still has a recovery key. Create a temporary identity
      // so the recovery-key matching logic below can rebind the player.
      user = {
        playerId:    `pending_recovery_${crypto.randomBytes(8).toString('hex')}`,
        displayName: 'Recovering…',
        avatarId:    null,
        isGuest:     true,
        guestRecoveryKey,
      };
    } else if (!user) {
      console.warn(`[game-ws] Auth failed for room ${roomCode}: no valid token or recovery key`);
      sendJson(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'Authentication required' });
      closeWithNotice(ws, 4001, 'Unauthorized');
      return;
    }

    let { playerId } = user;

    // Find game state — try in-memory first, then Supabase
    let gs = getGame(roomCode);

    if (!gs) {
      // Try to recover from Supabase
      try {
        const supabase = getSupabaseClient();
        const { data: room, error } = await readForSocket(ws, signal => {
          const readRoom = () => withReadSignal(signal, () => supabase.from('rooms')
            .select(`id, status, host_user_id, host_guest_id, ${GAME_SNAPSHOT_FIELDS}`).eq('code', roomCode).maybeSingle());
          return readRoomWithStartRecovery(supabase, readRoom, signal);
        });
        if (ws.readyState !== 1) return;

        if (error) {
          console.error('[game-ws] Recovery read error:', error.message);
          sendJson(ws, { type: 'error', code: 'SERVER_ERROR', message: 'Server error' });
          closeWithNotice(ws, 4500, 'Server error');
          return;
        }

        if (!room) {
          sendJson(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: 'Room not found' });
          closeWithNotice(ws, 4004, 'Room not found');
          return;
        }

        if (room.status === 'abandoned' || room.game_state?.status === 'abandoned') {
          sendJson(ws, { type: 'error', code: 'GAME_ABANDONED', message: 'Game was abandoned' });
          closeWithNotice(ws, 4005, 'Game abandoned');
          return;
        }

        if (room.status === 'starting') {
          closeWithNotice(ws, 4500, 'Opening deal is still being confirmed');
          return;
        }
        if (room.status !== 'in_progress' && room.status !== 'completed') {
          sendJson(ws, { type: 'error', code: 'GAME_NOT_STARTED', message: 'Game has not started yet' });
          closeWithNotice(ws, 4005, 'Game not started');
          return;
        }

        if (room.game_state) {
          // Another connection may have recovered the game while this read was in flight.
          gs = getGame(roomCode);
          if (!gs) {
            const snapshot = readGameSnapshot(room);
            snapshot.hostPlayerId ??= room.host_user_id ?? room.host_guest_id;
            if (!_admitReturningSeat(ws, roomCode, snapshot.players, playerId, user.isGuest && guestRecoveryKey)) return;
            gs = await _recoverSavedGame(supabase, roomCode, room.id, snapshot);
          }
        } else {
          sendJson(ws, { type: 'error', code: 'GAME_NOT_FOUND', message: 'Game state not available' });
          closeWithNotice(ws, 4005, 'Game state not available');
          return;
        }
      } catch (err) {
        if (ws.readyState !== 1) return;
        console.error('[game-ws] Recovery error:', err);
        sendJson(ws, { type: 'error', code: 'SERVER_ERROR', message: 'Server error' });
        closeWithNotice(ws, 4500, 'Server error');
        return;
      }
    }

    if (gs.status === 'abandoned') {
      sendJson(ws, { type: 'error', code: 'GAME_ABANDONED', message: 'Game was abandoned' });
      closeWithNotice(ws, 4005, 'Game abandoned');
      return;
    }

    // A socket that closed during the awaits above has no close listener yet.
    if (ws.readyState !== 1) {
      _releaseIdleResults(gs);
      return;
    }

    const playerInGame = _admitReturningSeat(ws, roomCode, gs.players, playerId, user.isGuest && guestRecoveryKey);
    if (!playerInGame) {
      _releaseIdleResults(gs);
      return;
    }
    const recoveredIdentity = playerInGame.playerId !== playerId;
    if (recoveredIdentity) {
      playerId = playerInGame.playerId;
    }

    const superseded = () => admissionOrders.get(getConnection(roomCode, playerId)) > admissionOrder;
    if (superseded()) {
      closeWithNotice(ws, 4006, 'This game was opened in another tab or window');
      return;
    }

    // Holds a seat this socket took back but never registered; a superseding socket keeps it.
    const holdIfUnclaimed = () => {
      if (getGame(roomCode) === gs && !getConnection(roomCode, playerId)) _startSeatHold(roomCode, playerId);
    };
    // The reclaim persist below is awaited before the main close listener exists.
    ws.once('close', holdIfUnclaimed);

    // ── Seat reclaim ──────────────────────────────────
    // If this player has an active reconnect window, they are reclaiming their
    // seat from the temporary bot that filled in while they were disconnected.
    const reconnectEntry = _reconnectWindows.get(`${roomCode}:${playerId}`);
    if (gs.status === 'active' && playerInGame?.isBot && (reconnectEntry || recoveredIdentity || !playerInGame.botReplacedAt)) {
      let identity;
      _pendingReclaims.add(`${roomCode}:${playerId}`);
      if (reconnectEntry) {
        cancelReconnectWindow(roomCode, playerId);
        identity = {
          displayName: reconnectEntry.originalDisplayName,
          avatarId: reconnectEntry.originalAvatarId,
          isGuest: reconnectEntry.originalIsGuest,
        };
      }
      // Serialized actions never reject, so this always clears.
      await _reclaimSeat(roomCode, gs, playerId, 'player_reconnected', identity);
      _pendingReclaims.delete(`${roomCode}:${playerId}`);
    }
    // ── Late reconnect after permanent bot assignment ──────────────
    // If the reconnect window has already expired (no _reconnectWindows entry)
    // but the player slot is stamped with `botReplacedAt`, the original human
    // is reconnecting after permanent bot assignment. Add them to the reclaim
    // queue so they regain their seat at the next turn boundary.
    //
    // This also handles crash recovery: if the server restarted after permanent
    // bot assignment, `_reconnectWindows` is empty but `botReplacedAt` survives
    // in the Supabase snapshot, so the reclaim queue is properly re-populated.
    else if (
      gs.status === 'active' &&
      playerInGame &&
      playerInGame.isBot &&
      playerInGame.botReplacedAt
    ) {
      // Only add to queue if not already queued (guard against duplicate connections).
      if (!isInReclaimQueue(roomCode, playerId)) {
        addToReclaimQueue(roomCode, playerId);
        console.log(
          `[game-ws] Late reconnect: player ${playerId} queued for seat reclaim ` +
          `in room ${roomCode} — will regain control at next turn boundary`
        );
      }
      // An eliminated seat never gets a turn, so the boundary reclaim would never fire.
      if (getCardCount(gs, playerId) === 0) await _executeReclaim(gs, playerId);
    }
    // ─────────────────────────────────────────────────────────────────────────

    ws.off('close', holdIfUnclaimed);
    if (getGame(roomCode) !== gs) {
      closeWithNotice(ws, 1011, 'Reload saved game');
      return;
    }
    if (ws.readyState !== 1) {
      // It closed during the reclaim persist, after taking the seat back.
      holdIfUnclaimed();
      // The reclaim cleared the bot timer, so a turn timer must drive this seat's turn.
      if (gs.status === 'active' && !_roomActions.has(gs) && !_turnTimers.has(roomCode) &&
          !_postDeclarationTimers.has(roomCode) && !_botDeclarationTimers.has(roomCode)) {
        scheduleTurnTimerIfNeeded(gs);
      }
      return;
    }

    const seatKey = `${roomCode}:${playerId}`;
    if (_abandoningSeats.has(seatKey)) {
      closeWithNotice(ws, 1011, 'Seat change in progress');
      return;
    }
    const seat = _admitReturningSeat(ws, roomCode, gs.players, playerId);
    if (!seat) {
      holdIfUnclaimed();
      return;
    }
    // Register the connection
    if (superseded()) {
      closeWithNotice(ws, 4006, 'This game was opened in another tab or window');
      return;
    }
    _cancelSeatHold(roomCode, playerId);
    const compact = parsed.query.updates === 'delta-v1';
    if (compact) enableCompactUpdates(ws);
    admissionOrders.set(ws, admissionOrder);
    registerConnection(roomCode, playerId, ws);
    delete seat.neverJoined;
    ws.once('close', _onClose);
    // The new page shows no selection until it sends one, so an older draft must not run.
    _replaceDraft(roomCode, playerId, null);

    const isReconnect = Boolean(reconnectEntry) || Boolean(playerInGame?.botReplacedAt);
    console.log(
      `[game-ws] Player ${playerId} connected to room ${roomCode}` +
      (isReconnect ? ' (reconnect)' : '') +
      (user.isGuest ? ' [guest]' : '')
    );

    // Send game init to this player
    sendGameInit(gs, playerId, ws);
    if (gs.status === 'completed' && !_isBotSeat(playerInGame)) {
      if (playerInGame.isGuest) _deliverRewards(gs,new Map([[playerId,ws]]));
      const summary = getVoteSummary(roomCode);
      if (summary && !_closingVote.has(gs)) sendJson(ws, _voteFrame(gs, summary, viewFor(playerId, gs.players)));
      else if (!summary && gs.rematchWindow && !_startingRooms.has(roomCode)) {
        if (!gs.rematchWindow.approvedVotes && gs.rematchWindow.expiresAt <= Date.now()) {
          sendJson(ws, { type: 'rematch_declined', reason: 'timeout' });
        } else {
          _openRematchVote(gs);
        }
      }
      _watchRematchHost(gs);
    }

    // ── Notify a reclaim-queued player that they are waiting ──────
    // If this player is now in the reclaim queue (just added above, or was
    // already queued from a previous connection attempt), send them a targeted
    // `reclaim_queued` message so the UI can show a "Waiting to reclaim" banner
    // instead of the normal game controls.
    if (isInReclaimQueue(roomCode, playerId)) {
      sendJson(ws, { type: 'reclaim_queued', playerId });
    }

    if (gs.status === 'active') {
      const declarerId = gs.currentTurnPlayerId;
      if (declarerId !== playerId && getPartialSelection(roomCode, declarerId)?.flow === 'declare') {
        sendJson(ws, { type: 'declaration_activity', declarerId, active: true });
      }
      const live = _turnTimers.get(roomCode);
      const selection = _postDeclarationTimers.get(roomCode);
      const takeover = _botDeclarationTimers.get(roomCode);
      if (live) {
        sendJson(ws, {
          type: live.isDeclarationPhase ? 'declaration_timer' : 'turn_timer',
          playerId: live.playerId,
          durationMs: live.isDeclarationPhase ? DECLARATION_PHASE_TIMEOUT_MS : HUMAN_TURN_TIMEOUT_MS,
          expiresAt: live.expiresAt,
        });
      }
      if (compact) {
        if (selection) sendJson(ws, {
          type: 'post_declaration_timer', declarerId: selection.declarerId, eligiblePlayers: selection.eligiblePlayers,
          durationMs: POST_DECLARATION_TURN_SELECTION_MS, expiresAt: selection.expiresAt,
        });
        if (takeover) sendJson(ws, {
          type: 'bot_declaration_timer', playerId: takeover.playerId,
          durationMs: BOT_DECLARATION_TAKEOVER_MS, expiresAt: takeover.expiresAt,
        });
        for (const player of gs.players) {
          const window = _reconnectWindows.get(`${roomCode}:${player.playerId}`);
          if (window) sendJson(ws, {
            type: 'player_disconnected', playerId: player.playerId,
            reconnectWindowMs: RECONNECT_WINDOW_MS, expiresAt: window.expiresAt,
          });
        }
      }
      // A joining socket must never extend a running clock or start a second action during selection.
      if (!_roomActions.has(gs) && !selection && !takeover) {
        if (!live) scheduleTurnTimerIfNeeded(gs);
        if (!_botTimers.has(roomCode) || isInReclaimQueue(roomCode, playerId)) scheduleBotTurnIfNeeded(gs);
      }
    }

    // ── Message handler ──────────────────────────────────────────────────────
    ws.on('message', async (data) => {
      if (_abandoningSeats.has(seatKey) || getConnection(roomCode, playerId) !== ws) return;

      // ── Per-connection rate limiting ────────────────────────────────────────
      const rlResult = rateLimiter.check(ws);
      if (rlResult === 'disconnect') {
        console.warn(`[game-ws] Rate limit disconnect: player=${playerId} room=${roomCode}`);
        closeWithNotice(ws, rateLimiter.RATE_LIMIT_CLOSE_CODE, 'Rate limit exceeded');
        return;
      }
      if (rlResult === 'limited') {
        ws.send(rateLimiter.RATE_LIMITED_PAYLOAD);
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        sendJson(ws, { type: 'error', message: 'Invalid JSON', code: 'INVALID_JSON' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'abandon_game':
          _abandoningSeats.add(seatKey);
          try {
            await _abandonSeat(roomCode, playerId);
          } finally {
            _abandoningSeats.delete(seatKey);
          }
          break;

        case 'ask_card': {
          const { targetPlayerId, cardId } = msg;
          if (!targetPlayerId || !cardId) {
            sendJson(ws, { type: 'error', message: 'targetPlayerId and cardId are required', code: 'MISSING_FIELDS' });
            return;
          }
          await handleAskCard(
            roomCode,
            playerId,
            targetPlayerId,
            cardId,
            Array.isArray(msg.batchCardIds) ? msg.batchCardIds : undefined,
            ws,
            false,
          );
          break;
        }

        case 'declare_suit': {
          const { halfSuitId, assignment } = msg;
          if (!halfSuitId || typeof halfSuitId !== 'string' || !assignment || typeof assignment !== 'object' ||
              !Object.values(assignment).every(id => typeof id === 'string')) {
            sendJson(ws, { type: 'error', message: 'halfSuitId and assignment are required', code: 'MISSING_FIELDS' });
            return;
          }
          await handleDeclare(roomCode, playerId, halfSuitId, assignment, ws, false);
          break;
        }

        case 'rematch_vote': {
          const { vote } = msg;
          if (typeof vote !== 'boolean') {
            sendJson(ws, { type: 'error', message: 'vote must be a boolean', code: 'MISSING_FIELDS' });
            return;
          }
          await handleRematchVote(roomCode, playerId, vote, ws);
          break;
        }

        case 'rematch_initiate': {
          await handleRematchInitiate(roomCode, playerId, msg.roundId, ws);
          break;
        }

        case 'partial_selection': {
          // The active player reports their current wizard step so the server
          // can complete the action deterministically if the turn timer fires.
          // No response is sent back — this is fire-and-forget.
          const {
            flow:       psFlow,
            halfSuitId: psHalfSuit,
            cardId:     psCard,
            assignment: psAssignment,
          } = msg;
          handlePartialSelection(
            roomCode,
            playerId,
            typeof psFlow     === 'string' ? psFlow     : undefined,
            typeof psHalfSuit === 'string' ? psHalfSuit : undefined,
            typeof psCard     === 'string' ? psCard     : undefined,
            psAssignment && typeof psAssignment === 'object' ? psAssignment : undefined,
            _moveCountOf(msg),
          );
          break;
        }

        case 'declare_progress':
          // Older clients still send their private assignments on every edit.
          break;

        case 'declare_selecting': {
          // ── Private half-suit selection ────────────────────────
          // The active player sends this when they pick a half-suit in Step 1
          // of the DeclareModal (suit picker). The selected suit is stored
          // server-side ONLY — it is NEVER broadcast to other players.
          //
          // This gives `executeTimedOutTurn` the information it needs to
          // continue the correct declaration if the turn timer fires before
          // the player clicks "Declare!".
          //
          // Send halfSuitId: null (or omit it) to clear the stored selection
          // when the player presses "Back" or dismisses the modal.
          // No response is sent back — this is fire-and-forget.
          const { halfSuitId: dsHalfSuit } = msg;
          handleDeclareSelecting(
            roomCode,
            playerId,
            typeof dsHalfSuit === 'string' ? dsHalfSuit : null,
            _moveCountOf(msg),
          );
          break;
        }

        case 'game_advance': {
          // ── Declaration result overlay dismissed ───────────────
          // The client sends this fire-and-forget acknowledgement after the
          // player dismisses (or auto-dismisses) the declaration result overlay.
          // The turn has already advanced server-side when `declaration_result`
          // was broadcast, so no server action is required here.
          // Silently ignored — no response sent back.
          break;
        }

        case 'choose_turn_recipient': {
          // ── Eliminated player designates their turn recipient ──
          // Sent by a human player after they are eliminated (hand is empty).
          // The server stores the choice in `gs.turnRecipients` so that
          // `_resolveValidTurn` can prefer this teammate when passing the turn.
          // Fire-and-forget: no response is sent back.
          const { recipientId: chosenRecipientId } = msg;
          if (typeof chosenRecipientId === 'string') {
            handleChooseTurnRecipient(roomCode, playerId, chosenRecipientId);
          }
          break;
        }

        case 'choose_next_turn': {
          // ── Current turn player redirects turn to a teammate ──
          // Sent by the current turn player (typically the declarant) in the
          // choice after a correct declaration to pass their turn to a same-team
          // teammate with cards. The server validates, updates currentTurnPlayerId,
          // broadcasts game_state, and restarts the turn timer.
          const { chosenPlayerId: nextPlayerId } = msg;
          if (typeof nextPlayerId === 'string') {
            handleChooseNextTurn(roomCode, playerId, nextPlayerId, ws);
          }
          break;
        }

        case 'set_bot_speed': {
          // Any seated human can change it; it applies to the whole game from the next bot turn.
          const { delayMs } = msg;
          const gs = getGame(roomCode);
          if (!gs || !Number.isFinite(delayMs) || delayMs < MIN_BOT_DELAY_MS || delayMs > MAX_BOT_DELAY_MS) {
            sendJson(ws, { type: 'error', message: `delayMs must be a number between ${MIN_BOT_DELAY_MS} and ${MAX_BOT_DELAY_MS}`, code: 'INVALID_BOT_SPEED' });
            break;
          }
          _setBotSpeed(roomCode, delayMs);
          break;
        }

        default:
          sendJson(ws, { type: 'error', message: `Unknown message type: ${msg.type}`, code: 'UNKNOWN_TYPE' });
      }
    });

    // ── Disconnect handler ───────────────────────────────────────────────────
    function _onClose() {
      rateLimiter.cleanup(ws);
      const registered = getConnection(roomCode, playerId);
      if (registered !== ws) return;
      removeConnection(roomCode, playerId);
      const wasQueued = isInReclaimQueue(roomCode, playerId);
      removeFromReclaimQueue(roomCode, playerId);

      // Only human players in active games get a seat hold.

      const currentGs = getGame(roomCode);
      if (currentGs?.status === 'completed') _watchRematchHost(currentGs);
      _releaseIdleResults(currentGs);
      if (currentGs && currentGs.status === 'active') {
        const player = currentGs.players.find((p) => p.playerId === playerId);
        if (player && !player.isBot) {
          _startSeatHold(roomCode, playerId);
          console.log(
            `[game-ws] Player ${playerId} disconnected from game ${roomCode} — ` +
            `seat held ${SEAT_HOLD_MS / 1000}s`
          );
          return;
        }
        if (wasQueued) void _abandonGameIfAllBots(roomCode);
      }

      console.log(`[game-ws] Player ${playerId} disconnected from game ${roomCode}`);
    }

    ws.on('error', (err) => {
      console.error(`[game-ws] Error for player ${playerId} in room ${roomCode}:`, err.message);
    });
  }

  return wss;
}

module.exports = {
  GAME_SOCKET_PATH,
  attachGameSocketServer,
  createGame,
  startGame,
  recoverGame,
  handleAskCard,
  handleDeclare,
  handleRematchVote,
  _openRematchVote,
  handleRematchInitiate,
  handlePartialSelection,
  /**
   * Store the declaring player's Step-1 suit selection privately.
   * Never broadcast to other players.
   */
  handleDeclareSelecting,
  scheduleBotTurnIfNeeded,
  scheduleTurnTimerIfNeeded,
  cancelTurnTimer,
  broadcastStateUpdate,
  sendGameInit,
  _handleRematchTimeout,
  cancelBotTimer,
  // Exported for unit testing:
  _cancelAskHandoff,
  executeTimedOutTurn,
  sanitizePartialStateForBroadcast,
  // Seat reclaim:
  _startReconnectWindow,
  _cancelReconnectWindow,
  _clearAllReconnectWindows,
  _startSeatHold,
  _cancelSeatHold,
  _clearAllSeatHolds,
  _seatHolds,
  _pendingReclaims,
  SEAT_HOLD_MS,
  // Concurrent timer infrastructure:
  startReconnectWindow,
  cancelReconnectWindow,
  handlePlayerDisconnect,
  // Permanent bot seat + mid-game reclaim:
  _executeReclaim,
  // Forced-failed declaration (AC 24):
  handleForcedFailedDeclaration,
  // Player elimination:
  _processNewlyEliminatedPlayers,
  handleChooseTurnRecipient,
  // declarant redirects turn to a same-team player after correct declaration
  handleChooseNextTurn,
  // Declaration phase timer:
  startDeclarationPhaseTimer,
  // Bot declaration takeover countdown:
  startBotDeclarationCountdown,
  cancelBotDeclarationTimer,
  // Post-declaration turn-selection timer (AC 28):
  startPostDeclarationTimer,
  cancelPostDeclarationTimer,
  _postDeclarationTimers,
  POST_DECLARATION_TURN_SELECTION_MS,
  // Countdown timer service: 1-second ticks + threshold events
  timerService,
  // Pending rematch settings: clear after new game starts
  clearPendingRematchSettings,
  // Exposed for test inspection only — do NOT mutate from outside this module:
  _declarationPhaseStarted,
  _botControlledDeclarations,
  _botDeclarationTimers,
  _reconnectWindows,
  _reconnectTimers,
  _turnTimers,
  BOT_TURN_DELAY_MS,
  RECONNECT_WINDOW_MS,
  TIMER_TICK_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  _broadcastHeartbeat,
  DECLARATION_PHASE_TIMEOUT_MS,
  BOT_DECLARATION_TAKEOVER_MS,
  // Rematch gathering countdown:
  _startRematchGatheringCountdown,
  notifyRematchPlayerJoined,
  _cancelRematchGathering,
  _clearAllRematchGatherings,
  _rematchGatheringState,
  REMATCH_GATHER_TIMEOUT_MS,
};
