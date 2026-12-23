'use strict';

/**
 * Game state factory and serialisation helpers.
 *
 * A GameState object is the single source of truth for a live game.
 * It lives in the in-memory gameStore (Map<roomCode, GameState>)
 * and is periodically persisted to Supabase for crash recovery.
 *
 * Shape:
 * {
 * roomCode: string,
 * roomId: string, // Supabase room UUID
 * variant: 'remove_2s'|'remove_7s'|'remove_8s',
 * playerCount: 6|8,
 * status: 'active'|'completed',
 * currentTurnPlayerId:string,
 * players: Player[],
 * hands: Map<playerId, Set<cardId>>,
 * declaredSuits: Map<halfSuitId, { teamId:1|2, declaredBy:string }>,
 * scores: { team1: number, team2: number },
 * lastMove: string|null,
 * winner: 1|2|null,
 * tiebreakerWinner: 1|2|null,
 * // Bot inference: not broadcast to clients
 * botKnowledge: Map<playerId, Map<cardId, boolean>>,
 * teamIntentMemory: Map<teamId, Map<halfSuitId, {
 *   strength:number, lastUpdatedMoveIndex:number, sourcePlayerId:string,
 *   focusCardId:string, lastOutcome:string
 * }>>,
 * // Call history for crash recovery
 * moveHistory: MoveRecord[],
 * }
 *
 * Note: partial-selection state (current wizard step for ask/declare) is
 * maintained in a SEPARATE store (partialSelectionStore.js) keyed by
 * `roomCode:playerId`. It is NOT part of the GameState object itself so
 * it never leaks into the Supabase snapshot or affects crash recovery.
 *
 * Player shape:
 * {
 * playerId: string,
 * displayName: string,
 * avatarId: string|null,
 * teamId: 1|2,
 * seatIndex: number,
 * isBot: boolean,
 * isGuest: boolean,
 * guestRecoveryKey?: string,
 * agreed?: boolean, // Not on a bot. Private, like adult: no client may see either
 * adult?: boolean,
 * }
 */

const { createHash } = require('node:crypto');
const { isVoicePlayer, hasEnoughVoicePlayers } = require('../lib/voicePlayers');
const { GAME_SNAPSHOT_FIELDS, readGameSnapshot, startGameJournal, resumeGameJournal, saveGameSnapshot } = require('./gameJournal');
const { buildDeck, shuffleDeck, dealCards, cardLabel } = require('./deck');
const { buildCardToHalfSuitMap, halfSuitLabel } = require('./halfSuits');
const { isGeneratedName } = require('../safety/names');
const { getPolicy } = require('../safety/policy');
const { viewFor } = require('../safety/views');

/** Default delay before a bot takes its turn (ms). Adjustable per game via `set_bot_speed`. */
const MIN_BOT_DELAY_MS = 6_000;
const MAX_BOT_DELAY_MS = 10_000;
const BOT_TURN_DELAY_MS = MIN_BOT_DELAY_MS;
const BOT_DIFFICULTIES = ['easy', 'medium', 'hard'];
// The last move of an abandoned game. These name nobody, so every viewer gets them as they are.
const EVERYONE_LEFT = 'All human players disconnected, so the game was abandoned.';
const LAST_PLAYER_LEFT = 'The last player left the game.';

/**
 * Create a brand-new game state from a lobby seat snapshot.
 *
 * @param {{
 * roomCode: string,
 * roomId: string,
 * variant: 'remove_2s'|'remove_7s'|'remove_8s',
 * playerCount: 6|8,
 * seats: Array<{
 * seatIndex: number,
 * playerId: string,
 * displayName: string,
 * avatarId: string|null,
 * teamId: 1|2,
 * isBot: boolean,
 * isGuest: boolean,
 * guestRecoveryKey?: string,
 * }>,
 * }} options
 * @returns {Object} A fresh GameState
 */
function createGameState({ roomCode, roomId, variant, playerCount, seats, botDifficulty = 'medium', memoryHintsEnabled = true, voiceEnabled = false, generation, hostPlayerId }) {
  // Sort seats by seatIndex to get a consistent player order.
  const sortedSeats = [...seats].sort((a, b) => a.seatIndex - b.seatIndex);

  // Build and deal the deck.
  const deck   = shuffleDeck(buildDeck(variant));
  const dealt  = dealCards(deck, playerCount);

  // Build the hands Map.
  /** @type {Map<string, Set<string>>} */
  const hands = new Map();
  for (let i = 0; i < sortedSeats.length; i++) {
    hands.set(sortedSeats[i].playerId, new Set(dealt[i]));
  }

  // The first turn goes to the player in seat 0.
  const firstTurnPlayerId = sortedSeats[0].playerId;
  const enableVoice = voiceEnabled === true && hasEnoughVoicePlayers(seats);

  const gs = {
    roomCode,
    roomId,
    hostPlayerId: hostPlayerId ?? sortedSeats.find(seat => !seat.isBot)?.playerId ?? null,
    startedAt: Date.now(),
    variant,
    botDifficulty,
    memoryHintsEnabled,
    voiceEnabled: enableVoice,
    voiceRoomKey: enableVoice ? _voiceRoomKey(roomCode, roomId, seats) : null,
    playerCount,
    status: 'active',
    currentTurnPlayerId: firstTurnPlayerId,
    botDelayMs: BOT_TURN_DELAY_MS,

    // Immutable player list (ordered by seatIndex).
    players: sortedSeats.map((s) => ({
      playerId:    s.playerId,
      displayName: s.displayName,
      avatarId:    s.avatarId ?? null,
      teamId:      s.teamId,
      seatIndex:   s.seatIndex,
      isBot:       s.isBot,
      isGuest:     s.isGuest,
      ...(s.customTaunts ? { customTaunts: s.customTaunts } : {}),
      ...(s.guestRecoveryKey ? { guestRecoveryKey: s.guestRecoveryKey } : {}),
      ...(s.isBot ? {} : { agreed: s.agreed, adult: s.adult }),
    })),

    hands,

    // Declared half-suits: halfSuitId → { teamId, declaredBy }
    /** @type {Map<string, { teamId: 1|2, declaredBy: string }>} */
    declaredSuits: new Map(),

    scores: { team1: 0, team2: 0 },
    lastMove: null,
    winner: null,
    tiebreakerWinner: null,

    // Bot inference state (not broadcast to clients)
    /** @type {Map<string, Map<string, boolean|null>>} */
    botKnowledge: new Map(),

    // Lightweight team signaling memory used by bots to coordinate asks.
    // Private server-side state: never broadcast, but persisted for recovery.
    /** @type {Map<1|2, Map<string, { strength:number, lastUpdatedMoveIndex:number, sourcePlayerId:string, focusCardId:string, lastOutcome:string }>>} */
    teamIntentMemory: new Map(),

    // Move history for crash recovery
    moveHistory: [],

    // ── Player elimination ─────────────────────────────────────
    // Set of playerIds whose hands are now empty (cards removed by a declaration).
    // Populated by applyDeclaration / applyForcedFailedDeclaration when a
    // player's card count drops to zero.
    /** @type {Set<string>} */
    eliminatedPlayerIds: new Set(),

    // Optional turn-recipient map: when an eliminated player (human or bot)
    // designates a teammate to receive their future turns, the choice is stored
    // here. _resolveValidTurn consults this map before falling back to seat order.
    /** @type {Map<string, string>} */
    turnRecipients: new Map(),
  };
  startGameJournal(gs, generation);
  return gs;
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

/**
 * Return all players on a given team.
 * @param {Object} gs - GameState
 * @param {1|2} teamId
 * @returns {Array}
 */
function getTeamPlayers(gs, teamId) {
  return gs.players.filter((p) => p.teamId === teamId);
}

/**
 * Return the team ID for a given player.
 * @param {Object} gs
 * @param {string} playerId
 * @returns {1|2|null}
 */
function getPlayerTeam(gs, playerId) {
  const p = gs.players.find((pl) => pl.playerId === playerId);
  return p ? p.teamId : null;
}

/**
 * Return the hand (Set<cardId>) for a player.
 * @param {Object} gs
 * @param {string} playerId
 * @returns {Set<string>}
 */
function getHand(gs, playerId) {
  return gs.hands.get(playerId) ?? new Set();
}

/**
 * Return the number of cards a player holds.
 * @param {Object} gs
 * @param {string} playerId
 * @returns {number}
 */
function getCardCount(gs, playerId) {
  return getHand(gs, playerId).size;
}

/**
 * Return the half-suit ID for a card given the game's variant.
 * Uses the shared card-to-half-suit map.
 * @param {Object} gs
 * @param {string} card
 * @returns {string}
 */
function cardHalfSuit(gs, card) {
  const map = buildCardToHalfSuitMap(gs.variant);
  return map.get(card);
}

/**
 * Return true if a half-suit has already been declared.
 * @param {Object} gs
 * @param {string} halfSuitId
 * @returns {boolean}
 */
function isHalfSuitDeclared(gs, halfSuitId) {
  return gs.declaredSuits.has(halfSuitId);
}

// ---------------------------------------------------------------------------
// Wire-safe serialization (sent to clients)
// ---------------------------------------------------------------------------

/**
 * Build the public game-state snapshot for everyone who shares this view.
 * Does NOT include any player's hand.
 *
 * @param {Object} gs - GameState
 * @param {Object} view - From viewFor
 * @returns {Object}
 */
function serializePublicState(gs, view) {
  // Declared suits as plain object array
  const declaredSuitsArr = Array.from(gs.declaredSuits.entries()).map(
    ([halfSuitId, info]) => ({ halfSuitId, teamId: info.teamId, declaredBy: info.declaredBy })
  );

  return {
    hostPlayerId:        gs.hostPlayerId,
    botDifficulty:       gs.botDifficulty ?? 'medium',
    memoryHintsEnabled:  gs.memoryHintsEnabled ?? true,
    voiceEnabled:        gs.voiceEnabled === true,
    status:              gs.status,
    ...(gs.matchDurationMs != null && { matchDurationMs: gs.matchDurationMs }),
    currentTurnPlayerId: gs.currentTurnPlayerId,
    moveCount:           (gs.moveHistory ?? []).length,
    ...(gs.askHandoff && { askHandoffFrom: gs.askHandoff.askerId }),
    scores:              { ...gs.scores },
    lastMove:            describeLastMove(gs, view),
    lastMoveDetails:     _latestPublicMove(gs),
    winner:              gs.winner,
    tiebreakerWinner:    gs.tiebreakerWinner,
    declaredSuits:       declaredSuitsArr,
    botDelayMs:          gs.botDelayMs,
  };
}

/**
 * Build the player list with card counts (not actual cards) for broadcast.
 *
 * Each player entry includes:
 * - cardCount: total cards held
 *
 * @param {Object} gs
 * @param {Object} view - From viewFor
 * @returns {Array}
 */
function serializePlayers(gs, { nameOf, linesOf }) {
  return gs.players.map((p) => {
    const hand = getHand(gs, p.playerId);
    const customTaunts = p.isBot || p.isGuest ? undefined : linesOf(p);

    return {
      playerId:      p.playerId,
      displayName:   nameOf(p),
      avatarId:      p.avatarId,
      teamId:        p.teamId,
      seatIndex:     p.seatIndex,
      isBot:         p.isBot,
      isGuest:       p.isGuest,
      ...(customTaunts && { customTaunts }),
      cardCount:     hand.size,
      isCurrentTurn: p.playerId === gs.currentTurnPlayerId,
      // eliminatedPlayerIds only advances on declarations, because only those hand the turn to a teammate.
      isEliminated:  hand.size === 0,
    };
  });
}

/**
 * Build a personalized game-init message for a specific player.
 * Includes their full hand but not other players' cards.
 *
 * @param {Object} gs
 * @param {string} playerId
 * @returns {Object}
 */
function serializeForPlayer(gs, playerId) {
  const hand = Array.from(getHand(gs, playerId));
  const view = viewFor(playerId, gs.players);

  return {
    type:        'game_init',
    roomCode:    gs.roomCode,
    variant:     gs.variant,
    playerCount: gs.playerCount,
    myPlayerId:  playerId,
    myHand:      hand,
    players:     serializePlayers(gs, view),
    gameState:   serializePublicState(gs, view),
    askHistory:  serializeAskHistory(gs),
    blockedPlayerIds: [...getPolicy(playerId).blocked],
  };
}

/**
 * Every ask so far, as the whole table saw it. Feeds the client's
 * "what I know" panel so a refreshed player doesn't lose the history.
 */
function serializeAskHistory(gs) {
  return (gs.moveHistory ?? [])
    .filter((move) => move.type === 'ask')
    .map(({ askerId, targetId, cardId, success }) => ({ askerId, targetId, cardId, success }));
}

function _publicMove(move) {
  if (move?.type === 'ask' && typeof move.askerId === 'string' &&
      typeof move.targetId === 'string' && typeof move.cardId === 'string' &&
      typeof move.success === 'boolean') {
    return { type: 'ask', askerId: move.askerId, targetId: move.targetId,
      cardId: move.cardId, success: move.success };
  }
  if (move?.type === 'declaration' && typeof move.declarerId === 'string' &&
      typeof move.halfSuitId === 'string' && typeof move.correct === 'boolean' &&
      (move.winningTeam === 1 || move.winningTeam === 2)) {
    return { type: 'declaration', declarerId: move.declarerId, halfSuitId: move.halfSuitId,
      correct: move.correct, winningTeam: move.winningTeam, timedOut: move.timedOut === true };
  }
  return null;
}

function _describeMove(gs, move, nameOf) {
  const _playerName = (playerId) => {
    const player = gs.players.find(seat => seat.playerId === playerId);
    return (player && nameOf(player)) ?? playerId;
  };
  if (move.type === 'ask') {
    return `${_playerName(move.askerId)} asked ${_playerName(move.targetId)} for ${cardLabel(move.cardId)} — ${move.success ? 'got it' : 'denied'}`;
  }
  const teamScore = `Team ${move.winningTeam} scores`;
  const suitName = halfSuitLabel(move.halfSuitId);
  return move.timedOut
    ? `${_playerName(move.declarerId)} ran out of time declaring ${suitName} — ${teamScore}`
    : `${_playerName(move.declarerId)} declared ${suitName} — ${move.correct ? 'correct!' : 'incorrect!'} ${teamScore}`;
}

function _latestPublicMove(gs) {
  if (!gs.lastMove || gs.status === 'abandoned') return null;
  const move = _publicMove(gs.moveHistory?.at(-1));
  // Exceptional messages can supersede history without recording a game action.
  return move && _describeMove(gs, move, player => player.displayName) === gs.lastMove ? move : null;
}

/** Gives every seat the name that `nameOf` returns for it, also in the last move, which is saved as text. */
function renameSeats(gs, nameOf) {
  if (gs.players.every(player => nameOf(player) === player.displayName)) return;
  const move = _latestPublicMove(gs);
  gs.players = gs.players.map(player => ({ ...player, displayName: nameOf(player) }));
  // Free-text legacy moves can include a previous name that no longer appears in the roster.
  gs.lastMove = move && _describeMove(gs, move, player => player.displayName);
}

/** The last move as this viewer may read it. `gs.lastMove` has the saved names, so it never goes to a client. */
function describeLastMove(gs, { nameOf }) {
  if (gs.lastMove === EVERYONE_LEFT || gs.lastMove === LAST_PLAYER_LEFT) return gs.lastMove;
  const move = _latestPublicMove(gs);
  return move && _describeMove(gs, move, nameOf);
}

function _serializeNestedMap(entries) {
  return Object.fromEntries(Array.from(entries ?? [], ([id, values]) => [
    id, Object.fromEntries(values instanceof Set ? Array.from(values, key => [key, 1]) : values),
  ]));
}

function _restoreNestedMap(entries, castKey = String) {
  return new Map(Object.entries(entries ?? {}).map(([id, values]) => [
    castKey(id), new Map(Object.entries(values ?? {})),
  ]));
}

/**
 * Build the JSON-safe snapshot stored in rooms.game_state.
 *
 * @param {Object} gs - GameState
 * @returns {Object}
 */
function buildPersistedSnapshot(gs) {
  return {
    hostPlayerId: gs.hostPlayerId,
    ...(gs.startedAt != null && { startedAt: gs.startedAt }),
    ...(gs.matchDurationMs != null && { matchDurationMs: gs.matchDurationMs }),
    ...(gs.rematchWindow && { rematchWindow: gs.rematchWindow }),
    variant:             gs.variant,
    playerCount:         gs.playerCount,
    botDifficulty:       gs.botDifficulty ?? 'medium',
    memoryHintsEnabled:  gs.memoryHintsEnabled ?? true,
    voiceEnabled:        gs.voiceEnabled === true,
    voiceRoomKey:        gs.voiceRoomKey ?? null,
    status:              gs.status,
    currentTurnPlayerId: gs.currentTurnPlayerId,
    players:             gs.players,
    hands:               Object.fromEntries(
      Array.from(gs.hands.entries()).map(([pid, set]) => [pid, Array.from(set)])
    ),
    declaredSuits: Object.fromEntries(
      Array.from(gs.declaredSuits.entries())
    ),
    scores:         gs.scores,
    lastMove:       gs.lastMove,
    winner:         gs.winner,
    tiebreakerWinner: gs.tiebreakerWinner,
    botDelayMs:     gs.botDelayMs,
    moveHistory:    gs.moveHistory,
    teamIntentMemory: _serializeNestedMap(gs.teamIntentMemory),
    botKnowledge: _serializeNestedMap(gs.botKnowledge),
    botHalfSuitPresence: _serializeNestedMap(gs.botHalfSuitPresence),
    // persist eliminated player IDs and turn recipients
    eliminatedPlayerIds: Array.from(gs.eliminatedPlayerIds ?? []),
    turnRecipients:      Object.fromEntries(gs.turnRecipients ?? new Map()),
  };
}

function persistGameState(gs, supabase, draft = gs) {
  return saveGameSnapshot(gs, supabase, buildPersistedSnapshot(draft));
}

/** The seats a finished game keeps. Nobody's age stays, and `agreed` only where the name may still be shown. */
function finishedSeats(players) {
  return players.map(({ agreed, adult, ...seat }) => {
    const { ageGroup } = getPolicy(seat.playerId);
    const wasAdult = ageGroup ? ageGroup === 'adult' : adult;
    return agreed && (wasAdult || isGeneratedName(seat.displayName)) ? { ...seat, agreed } : seat;
  });
}

async function markRoomAbandoned(roomCode, supabase, snapshotSource = null) {
  if (snapshotSource) {
    const players = finishedSeats(snapshotSource.players);
    const draft = Object.assign(Object.create(snapshotSource), { status: 'abandoned', players });
    return persistGameState(snapshotSource, supabase, draft);
  }
  const { error } = await supabase.from('rooms').update({ status: 'abandoned' })
    .eq('code', roomCode).in('status', ['in_progress', 'starting', 'waiting']);
  if (error) throw error;
}

/**
 * Sweep all stale 'waiting', 'starting' and 'in_progress' rooms in Supabase
 * and mark them 'abandoned'.
 *
 * Intended to be called once at server startup so rooms that were left open
 * by a previous server instance (crash / graceful restart) are correctly
 * classified. Only rooms whose updated_at is older than
 * `staleAfterMs` are touched — this preserves any room that was updated
 * very recently and whose players might still be reconnecting.
 *
 * Uses the mark_stale_games_abandoned() Postgres function added by migration
 * 009 so the sweep is a single round-trip to the DB.
 *
 * @param {Object} supabase - Supabase client (service-role)
 * @param {number} [staleAfterMs=7200000] - Rooms idle longer than this are
 * considered abandoned (default: 2 hours)
 * @returns {Promise<void>}
 */
async function markStaleGamesAbandoned(supabase, staleAfterMs = 2 * 60 * 60 * 1000) {
  try {
    // Convert ms to a Postgres interval string (e.g. '7200 seconds')
    const staleAfterSeconds = Math.floor(staleAfterMs / 1000);
    const { data, error } = await supabase
      .rpc('mark_stale_games_abandoned', {
        stale_after: `${staleAfterSeconds} seconds`,
      });

    if (error) {
      console.warn('[gameState] markStaleGamesAbandoned RPC error:', error.message);
    } else {
      const count = typeof data === 'number' ? data : 0;
      if (count > 0) {
        console.log(`[gameState] Startup cleanup: marked ${count} stale waiting/starting/in_progress room(s) as abandoned`);
      }
    }
  } catch (err) {
    console.error('[gameState] markStaleGamesAbandoned error:', err);
  }
}

/**
 * Restore a game state from a Supabase snapshot.
 * Called on server restart / crash recovery.
 *
 * @param {Object} snapshot - Raw JSON from Supabase game_state column
 * @param {string} roomCode
 * @param {string} roomId
 * @returns {Object} Restored GameState
 */
function restoreGameState(snapshot, roomCode, roomId, seatNames) {
  const gs = {
    roomCode,
    roomId,
    hostPlayerId: snapshot.hostPlayerId ?? snapshot.players.find(seat => _isPlayerSeat(seat) && !seat.isBot)?.playerId ?? null,
    startedAt: snapshot.startedAt,
    matchDurationMs: snapshot.matchDurationMs,
    ...(snapshot.rematchWindow && { rematchWindow: snapshot.rematchWindow }),
    variant:             snapshot.variant,
    botDifficulty:       snapshot.botDifficulty ?? 'medium',
    memoryHintsEnabled:  snapshot.memoryHintsEnabled ?? true,
    voiceEnabled:        snapshot.voiceEnabled === true && Boolean(snapshot.voiceRoomKey),
    voiceRoomKey:        snapshot.voiceRoomKey ?? null,
    playerCount:         snapshot.playerCount,
    status:              snapshot.status,
    currentTurnPlayerId: snapshot.currentTurnPlayerId,
    players:             snapshot.players.filter(_isPlayerSeat).map(_restoreSeat),
    hands:               new Map(
      Object.entries(snapshot.hands).map(([pid, cards]) => [pid, new Set(cards)])
    ),
    declaredSuits: new Map(Object.entries(snapshot.declaredSuits)),
    scores:        snapshot.scores,
    lastMove:      snapshot.lastMove,
    winner:        snapshot.winner,
    tiebreakerWinner: snapshot.tiebreakerWinner,
    botDelayMs: Number.isFinite(snapshot.botDelayMs)
      ? Math.max(MIN_BOT_DELAY_MS, Math.min(MAX_BOT_DELAY_MS, snapshot.botDelayMs))
      : BOT_TURN_DELAY_MS,
    botKnowledge: _restoreNestedMap(snapshot.botKnowledge),
    botHalfSuitPresence: _restoreNestedMap(snapshot.botHalfSuitPresence),
    teamIntentMemory: _restoreNestedMap(snapshot.teamIntentMemory, Number),
    moveHistory:   snapshot.moveHistory ?? [],
    // restore elimination state
    eliminatedPlayerIds: new Set(snapshot.eliminatedPlayerIds ?? []),
    turnRecipients:      new Map(Object.entries(snapshot.turnRecipients ?? {})),
  };
  resumeGameJournal(gs, snapshot.gameCursor, buildPersistedSnapshot(gs));
  if (seatNames) renameSeats(gs, p => seatNames.get(p.playerId) ?? p.displayName);
  return gs;
}

function _restoreSeat(player) {
  if (!player.customTaunts) return player;
  // Older snapshots included lines from other avatars on the same account.
  const { customTaunts, ...seat } = player;
  const given = customTaunts.given.filter(line => line.avatarId === seat.avatarId);
  const denied = customTaunts.denied.filter(line => line.avatarId === seat.avatarId);
  return given.length || denied.length ? { ...seat, customTaunts: { given, denied } } : seat;
}

function _isPlayerSeat(seat) {
  return typeof seat?.playerId === 'string' && seat.role !== 'spectator' &&
    seat.isSpectator !== true && !seat.playerId.startsWith('spectator_');
}

function findPlayerSeat(players, playerId, recoveryKey) {
  const seats = players.filter(_isPlayerSeat);
  return seats.find(player => player.playerId === playerId)
    ?? (recoveryKey ? seats.find(player => player.guestRecoveryKey === recoveryKey) : undefined);
}

function findReturningSeat(players, playerId, recoveryKey) {
  const seat = findPlayerSeat(players, playerId, recoveryKey);
  return seat?.abandoned ? undefined : seat;
}

function _voiceRoomKey(roomCode, roomId, seats) {
  const accounts = seats.filter(isVoicePlayer).map(seat => seat.playerId).sort();
  const roster = createHash('sha256').update(JSON.stringify([roomId, accounts])).digest('hex').slice(0, 32);
  return `${roomCode.toUpperCase()}-${roster}`;
}

module.exports = {
  BOT_DIFFICULTIES,
  EVERYONE_LEFT,
  LAST_PLAYER_LEFT,
  GAME_SNAPSHOT_FIELDS,
  readGameSnapshot,
  findPlayerSeat,
  findReturningSeat,
  BOT_TURN_DELAY_MS,
  MIN_BOT_DELAY_MS,
  MAX_BOT_DELAY_MS,
  createGameState,
  getTeamPlayers,
  getPlayerTeam,
  getHand,
  getCardCount,
  cardHalfSuit,
  isHalfSuitDeclared,
  serializePublicState,
  serializePlayers,
  serializeForPlayer,
  describeLastMove,
  renameSeats,
  buildPersistedSnapshot,
  persistGameState,
  restoreGameState,
  finishedSeats,
  // AC 52: abandoned-game cleanup
  markRoomAbandoned,
  markStaleGamesAbandoned,
};
