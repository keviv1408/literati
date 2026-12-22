'use strict';

/**
 * Bot player generation for the lobby fill timer.
 *
 * When the 2-minute lobby countdown expires (or the host manually starts with
 * an unfull room), this module generates bot players to occupy any empty seats.
 *
 * Bot IDs follow the "bot_<timestamp>_<seatIndex>" format and bot names use
 * the same memorable fixed-name pool surfaced in the frontend UI.
 */

const { chooseLobbyAvatar } = require('../lobby/availableAvatar');
const { shuffleDeck } = require('./deck');

// Must match the faces frontend/src/utils/avatar.ts draws for these names.
const BOT_AVATARS = {
  ziggy: 'avatar-10',
  mochi: 'avatar-8',
  nova: 'avatar-12',
  tango: 'avatar-2',
  pebble: 'avatar-6',
  echo: 'avatar-5',
  jinx: 'avatar-1',
  vega: 'avatar-9',
};

// Helpers

/**
 * Capitalise the first letter of a word, lower-casing the rest.
 *
 * @param {string} word
 * @returns {string}
 */
function _cap(word) {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/**
 * Convert a bot name key to a display name ("ziggy" -> "Ziggy").
 *
 * @param {string} key
 * @returns {string}
 */
function _keyToDisplayName(key) {
  return key.split('_').map(_cap).join(' ');
}

/**
 * Order the bot names from best to worst fit for this table: names whose usual
 * face is free, then names whose face is taken, then names a player is using.
 *
 * @param {Array<Object>} seats - Seats already occupied.
 * @returns {string[]} All bot name keys, in random order within each group.
 */
function _rankBotKeys(seats) {
  const usedWords = new Set(seats.flatMap((seat) => (seat.displayName ?? '').toLowerCase().split(/[^a-z]+/)));
  const usedAvatars = new Set(seats.map((seat) => seat.avatarId));
  const rank = (key) => (usedWords.has(key) ? 2 : usedAvatars.has(BOT_AVATARS[key]) ? 1 : 0);
  return shuffleDeck(Object.keys(BOT_AVATARS)).sort((a, b) => rank(a) - rank(b));
}

// Public API

/**
 * Generate bot seat descriptors for all unoccupied seats in a lobby.
 *
 * Returns a seat descriptor for each empty seat.
 *
 * BALANCE GUARANTEE
 * -----------------
 * The algorithm guarantees that the final game will have exactly
 * Math.floor(playerCount 2) players on each team, regardless of how
 * many humans are present or which teams they chose:
 *
 * 1. Count existing players per team from occupiedSeats (both humans and
 * any pre-placed bots).
 * 2. Compute the per-team deficit: target − current (clamped to ≥ 0).
 * 3. For each empty seat, prefer the "natural" team (even → T1, odd → T2)
 * to maintain the T1-T2-T1-T2 clockwise table-layout alternation.
 * If the natural team's deficit is already satisfied, cross-assign to
 * the other team so the overall count still reaches the target.
 *
 * This approach respects the existing human distribution: if humans are
 * skewed toward one team, bots fill the under-represented team first.
 *
 * @param {number} playerCount - Total seats in the room (6 or 8).
 * @param {Map<number, Object>} occupiedSeats - seatIndex → LobbySeat (with teamId).
 * @returns {Array<Object>} Bot LobbySeat descriptors for every empty seat.
 */
function fillWithBots(playerCount, occupiedSeats) {
  const target = Math.floor(playerCount / 2); // players needed per team

  // ── Step 1: Count existing players per team ──────────────────────────────
  let countT1 = 0;
  let countT2 = 0;
  for (const seat of occupiedSeats.values()) {
    if (seat.teamId === 1) countT1++;
    else                   countT2++;
  }

  // ── Step 2: Per-team deficit (how many bots each team needs) ─────────────
  let needT1 = Math.max(0, target - countT1);
  let needT2 = Math.max(0, target - countT2);

  // ── Step 3: Rank the bot names that suit this table ──────────────────────
  const seated  = [...occupiedSeats.values()];
  const botKeys = _rankBotKeys(seated);

  const bots   = [];
  const nowMs  = Date.now();

  // ── Step 4: Assign bots to empty seats ────────────────────────────────────
  for (let seatIndex = 0; seatIndex < playerCount; seatIndex++) {
    if (occupiedSeats.has(seatIndex)) continue; // seat occupied — skip

    // Natural parity: even seat → Team 1, odd seat → Team 2.
    // This preserves the T1-T2-T1-T2 alternating clockwise table layout.
    const naturalTeam = seatIndex % 2 === 0 ? 1 : 2;

    // Select team: use natural parity if that team still has deficit;
    // otherwise cross-assign to the other team to maintain overall balance.
    let teamId;
    if (naturalTeam === 1) {
      teamId = /** @type {1|2} */ (needT1 > 0 ? 1 : 2);
    } else {
      teamId = /** @type {1|2} */ (needT2 > 0 ? 2 : 1);
    }

    // Consume one slot from the chosen team's deficit counter.
    if (teamId === 1) needT1--;
    else              needT2--;

    const nameKey = botKeys[bots.length];

    bots.push({
      seatIndex,
      playerId:    `bot_${nowMs}_${seatIndex}`,
      displayName: _keyToDisplayName(nameKey),
      avatarId:    chooseLobbyAvatar(BOT_AVATARS[nameKey], [...seated, ...bots]),
      teamId,
      isBot:       true,
      isGuest:     false,
    });
  }

  return bots;
}

module.exports = {
  fillWithBots,

  _keyToDisplayName,
};
