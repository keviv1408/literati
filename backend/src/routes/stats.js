/**
 * Stats API routes
 *
 * GET /api/stats/leaderboard   — Public leaderboard (players with >= 5 games completed)
 * GET /api/stats/profile/:userId — Public player stats profile
 */

const express = require('express');
const { optionalAuth } = require('../middleware/auth');
const { getPlayerIdentifier } = require('../rooms/roomBlocklist');
const { namesFor } = require('../safety/views');
const { accountNamePattern, getPublicSeatNames } = require('../sessions/accountProfile');
const { getSupabaseClient } = require('../db/supabase');

const router = express.Router();
// Public routes. A token is optional, and decides which names the caller sees.
router.use(optionalAuth);

function _namesFor({ user }, rows) {
  return namesFor(getSupabaseClient(), getPlayerIdentifier(user), rows, user?.answer);
}

/**
 * GET /api/stats/leaderboard
 *
 * Returns paginated leaderboard of players with at least 5 completed games.
 * Sorted by wins DESC, then games_completed DESC, then user_id ASC for stability.
 *
 * Query params:
 *   limit  {number}  Max results to return (default 20, at most 100)
 *   offset {number}  Pagination offset (default 0)
 *
 * Response 200:
 *   {
 *     leaderboard: [ { rank, displayName, avatarId, wins, losses, gamesCompleted, winRate } ],
 *     total,
 *     limit,
 *     offset
 *   }
 *
 * Errors:
 *   500 — Failed to load leaderboard
 */
router.get('/leaderboard', async (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

  const supabase = getSupabaseClient();

  try {
    const { data, error, count } = await supabase
      .rpc('leaderboard_entries', {}, { count: 'exact' })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error('Error fetching leaderboard:', error);
      return res.status(500).json({ error: 'Failed to load leaderboard' });
    }

    const names = await _namesFor(req, (data || []).map((row) => ({ playerId: row.user_id, displayName: row.display_name })));
    const leaderboard = (data || []).map((row, index) => {
      const gamesCompleted = row.games_completed || 0;
      const wins = row.wins || 0;
      const winRate = gamesCompleted > 0
        ? Math.round((wins / gamesCompleted) * 100) / 100
        : 0;

      return {
        rank: offset + index + 1,
        displayName: names.get(row.user_id),
        avatarId: row.avatar_id,
        wins,
        losses: row.losses || 0,
        gamesCompleted,
        winRate,
      };
    });

    return res.status(200).json({
      leaderboard,
      total: count || 0,
      limit,
      offset,
    });
  } catch (err) {
    console.error('Unexpected error fetching leaderboard:', err);
    return res.status(500).json({ error: 'Failed to load leaderboard' });
  }
});

/**
 * GET /api/stats/profile/:userId
 *
 * Returns stats and profile info for a single player.
 *
 * Response 200:
 *   {
 *     profile: {
 *       displayName, avatarId,
 *       wins, losses, gamesCompleted, gamesPlayed,
 *       declarationsCorrect, declarationsIncorrect,
 *       winRate
 *     }
 *   }
 *
 * Errors:
 *   404 — Profile not found
 *   500 — Internal error
 */
async function _getProfile(req, res) {
  const { username, userId } = req.params;
  if (username !== undefined && !username.trim()) {
    return res.status(400).json({ error: 'Username is required' });
  }
  const namePattern = userId ? null : accountNamePattern(username);
  if (!userId && !namePattern) return res.status(404).json({ error: 'Profile not found' });
  const supabase = getSupabaseClient();

  try {
    const query = supabase.from('user_profiles').select('id, display_name, avatar_id');
    const lookup = userId ? query.eq('id', userId) : query.ilike('display_name', namePattern);
    const { data: profileRow, error: profileError } = await lookup.maybeSingle();

    if (profileError) {
      console.error('Error looking up player profile:', profileError);
      return res.status(500).json({ error: 'Failed to load profile' });
    }

    if (!profileRow) {
      return res.status(404).json({ error: 'Profile not found' });
    }

    // Now fetch stats for this user_id
    const { data: statsRow, error: statsError } = await supabase
      .from('user_stats')
      .select('wins, losses, games_completed, games_played, declarations_correct, declarations_incorrect, declarations_attempted')
      .eq('user_id', profileRow.id)
      .maybeSingle();

    if (statsError) {
      console.error('Error fetching stats for user:', statsError);
      return res.status(500).json({ error: 'Failed to load profile' });
    }

    const gamesCompleted = (statsRow && statsRow.games_completed) || 0;
    const wins = (statsRow && statsRow.wins) || 0;
    const winRate = gamesCompleted > 0
      ? Math.round((wins / gamesCompleted) * 100) / 100
      : 0;

    const declarationsCorrect   = (statsRow && statsRow.declarations_correct)   || 0;
    const declarationsIncorrect = (statsRow && statsRow.declarations_incorrect) || 0;
    const declarationsAttempted = statsRow && statsRow.declarations_attempted != null
      ? statsRow.declarations_attempted
      : declarationsCorrect + declarationsIncorrect;

    const names = await _namesFor(req, [{ playerId: profileRow.id, displayName: profileRow.display_name }]);
    const profile = {
      displayName: names.get(profileRow.id),
      avatarId: profileRow.avatar_id || null,
      wins,
      losses: (statsRow && statsRow.losses) || 0,
      gamesCompleted,
      gamesPlayed: (statsRow && statsRow.games_played) || 0,
      declarationsCorrect,
      declarationsIncorrect,
      declarationsAttempted,
      winRate,
    };

    return res.status(200).json({ profile });
  } catch (err) {
    console.error('Unexpected error fetching profile:', err);
    return res.status(500).json({ error: 'Failed to load profile' });
  }
}

router.get('/profile/:userId', _getProfile);
router.get('/profile/by-username/:username', _getProfile);

/**
 * GET /api/stats/game-summary/:roomCode
 *
 * Returns a post-game summary for a completed game, aggregating declaration
 * and ask-card statistics per player from the persisted game_state.
 *
 * Path params:
 *   roomCode  {string}  6-character room code
 *
 * Response 200:
 *   {
 *     roomCode,
 *     winner: 1 | 2 | null,
 *     tiebreakerWinner: 1 | 2 | null,
 *     scores: { team1, team2 },
 *     variant: 'remove_2s' | 'remove_7s' | 'remove_8s',
 *     declaredSuits: [ { halfSuitId, teamId, declaredBy } ],
 *     playerSummaries: [
 *       {
 *         playerId, displayName, avatarId, teamId,
 *         isBot, isGuest,
 *         declarationAttempts, declarationSuccesses, declarationFailures,
 *         askAttempts, askSuccesses, askFailures,
 *         repeatedAskAttempts, cardsWonFromOpponents,
 *         mostTargetedOpponentId, mostTargetedOpponentAskCount,
 *         averageMoveTimeMs
 *       }
 *     ],
 *     mvpPlayerId: string | null
 *   }
 *
 * Errors:
 *   400 — Invalid room code format
 *   404 — Game not found or not completed
 *   500 — Internal error
 */
router.get('/game-summary/:roomCode', async (req, res) => {
  const { roomCode } = req.params;

  // Basic format validation: 6 alphanumeric characters
  if (!roomCode || !/^[A-Z0-9]{6}$/i.test(roomCode)) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  const supabase = getSupabaseClient();

  try {
    // Fetch the completed room record with its persisted game state
    const { data, error } = await supabase
      .from('rooms')
      .select('code, status, game_state')
      .eq('code', roomCode.toUpperCase())
      .eq('status', 'completed')
      .maybeSingle();

    if (error) {
      console.error('Error fetching game summary:', error);
      return res.status(500).json({ error: 'Failed to load game summary' });
    }

    if (!data) {
      return res.status(404).json({ error: 'Completed game not found for this room code' });
    }

    const gs = data.game_state;

    if (!gs) {
      return res.status(404).json({ error: 'Game state not available for this room' });
    }

    const declaredSuits = Object.entries(gs.declaredSuits || {}).map(
      ([halfSuitId, info]) => ({
        halfSuitId,
        teamId: info.teamId,
        declaredBy: info.declaredBy,
      })
    );

    // Build a lookup map of playerId → player info from the players array
    const players = Array.isArray(gs.players) ? gs.players : [];
    const nicknames = await getPublicSeatNames(supabase, players);
    const names = await _namesFor(req, players.map((p) => ({
      playerId: p.playerId,
      displayName: nicknames.get(p.playerId) ?? (p.displayName || null),
      isGuest: p.isGuest,
      agreed: p.agreed,
    })));
    const playerMap = {};
    for (const p of players) {
      playerMap[p.playerId] = {
        playerId: p.playerId,
        displayName: names.get(p.playerId),
        avatarId: p.avatarId || null,
        teamId: p.teamId,
        seatIndex: typeof p.seatIndex === 'number' ? p.seatIndex : Number.MAX_SAFE_INTEGER,
        isBot: p.isBot === true,
        isGuest: p.isGuest === true,
        declarationAttempts: 0,
        declarationSuccesses: 0,
        declarationFailures: 0,
        askAttempts: 0,
        askSuccesses: 0,
        askFailures: 0,
        repeatedAskAttempts: 0,
        cardsWonFromOpponents: 0,
        mostTargetedOpponentId: null,
        mostTargetedOpponentAskCount: 0,
        totalMoveTimeMs: 0,
        timedMoveCount: 0,
      };
    }

    // Walk the move history and accumulate declaration / ask stats per player.
    // A "repeated ask" means the asker's team had already asked the same target
    // for the same card earlier in the match.
    const moveHistory = Array.isArray(gs.moveHistory) ? gs.moveHistory : [];
    const seenTeamAskKeys = new Set();
    const askTargetCountsByAsker = new Map();
    for (const move of moveHistory) {
      if (move.type === 'declaration' || move.type === 'forced_failed_declaration') {
        const declarerId = move.declarerId;
        if (!declarerId) continue;

        // Include declarers who may have been eliminated / are bots (they exist in playerMap)
        if (!playerMap[declarerId]) {
          // Player not in the players list (unlikely but guard anyway)
          playerMap[declarerId] = {
            playerId: declarerId,
            displayName: null,
            avatarId: null,
            teamId: null,
            seatIndex: Number.MAX_SAFE_INTEGER,
            isBot: false,
            isGuest: false,
            declarationAttempts: 0,
            declarationSuccesses: 0,
            declarationFailures: 0,
            askAttempts: 0,
            askSuccesses: 0,
            askFailures: 0,
            repeatedAskAttempts: 0,
            cardsWonFromOpponents: 0,
            mostTargetedOpponentId: null,
            mostTargetedOpponentAskCount: 0,
            totalMoveTimeMs: 0,
            timedMoveCount: 0,
          };
        }

        playerMap[declarerId].declarationAttempts += 1;
        if (move.correct === true) {
          playerMap[declarerId].declarationSuccesses += 1;
        } else {
          playerMap[declarerId].declarationFailures += 1;
        }
        continue;
      }

      if (move.type !== 'ask') continue;

      const askerId = move.askerId;
      if (!askerId || !playerMap[askerId]) continue;

      const askerSummary = playerMap[askerId];
      askerSummary.askAttempts += 1;

      if (move.targetId) {
        let targetCounts = askTargetCountsByAsker.get(askerId);
        if (!targetCounts) {
          targetCounts = new Map();
          askTargetCountsByAsker.set(askerId, targetCounts);
        }
        targetCounts.set(move.targetId, (targetCounts.get(move.targetId) ?? 0) + 1);
      }

      if (move.success === true) {
        askerSummary.askSuccesses += 1;
        askerSummary.cardsWonFromOpponents += 1;
      } else {
        askerSummary.askFailures += 1;
      }

      const teamScope = askerSummary.teamId != null
        ? `team:${askerSummary.teamId}`
        : `player:${askerId}`;
      const askKey = `${teamScope}|${move.targetId || ''}|${move.cardId || ''}`;
      if (seenTeamAskKeys.has(askKey)) {
        askerSummary.repeatedAskAttempts += 1;
      } else {
        seenTeamAskKeys.add(askKey);
      }
    }

    for (let i = 1; i < moveHistory.length; i++) {
      const move = moveHistory[i];
      const prevMove = moveHistory[i - 1];
      const moveTs = typeof move.ts === 'number' ? move.ts : null;
      const prevTs = typeof prevMove?.ts === 'number' ? prevMove.ts : null;
      if (moveTs == null || prevTs == null || moveTs < prevTs) continue;

      const actorId =
        move.type === 'ask'
          ? move.askerId
          : move.type === 'declaration' || move.type === 'forced_failed_declaration'
            ? move.declarerId
            : null;

      if (!actorId || !playerMap[actorId]) continue;

      playerMap[actorId].totalMoveTimeMs += moveTs - prevTs;
      playerMap[actorId].timedMoveCount += 1;
    }

    for (const [askerId, targetCounts] of askTargetCountsByAsker.entries()) {
      const askerSummary = playerMap[askerId];
      if (!askerSummary) continue;

      const bestTargetId = Array.from(targetCounts.entries())
        .sort((a, b) => {
          if (b[1] !== a[1]) return b[1] - a[1];
          const targetASeat = playerMap[a[0]]?.seatIndex ?? Number.MAX_SAFE_INTEGER;
          const targetBSeat = playerMap[b[0]]?.seatIndex ?? Number.MAX_SAFE_INTEGER;
          return targetASeat - targetBSeat;
        })[0];

      if (bestTargetId) {
        askerSummary.mostTargetedOpponentId = bestTargetId[0];
        askerSummary.mostTargetedOpponentAskCount = bestTargetId[1];
      }
    }

    // MVP = highest ask success rate, then most cards won from opponents,
    // then more ask attempts, then earlier seat order.
    const mvpCandidate = players
      .map((p) => playerMap[p.playerId])
      .filter((summary) => summary && summary.askAttempts > 0)
      .sort((a, b) => {
        const left = a.askSuccesses * b.askAttempts;
        const right = b.askSuccesses * a.askAttempts;
        if (left !== right) return right - left;
        if (b.cardsWonFromOpponents !== a.cardsWonFromOpponents) {
          return b.cardsWonFromOpponents - a.cardsWonFromOpponents;
        }
        if (b.askAttempts !== a.askAttempts) return b.askAttempts - a.askAttempts;
        return a.seatIndex - b.seatIndex;
      })[0] ?? null;

    // Convert the map to an array preserving original seat order
    const playerSummaries = players.map((p) => {
      const summary = playerMap[p.playerId];
      return {
        playerId: summary.playerId,
        displayName: summary.displayName,
        avatarId: summary.avatarId,
        teamId: summary.teamId,
        isBot: summary.isBot,
        isGuest: summary.isGuest,
        declarationAttempts: summary.declarationAttempts,
        declarationSuccesses: summary.declarationSuccesses,
        declarationFailures: summary.declarationFailures,
        askAttempts: summary.askAttempts,
        askSuccesses: summary.askSuccesses,
        askFailures: summary.askFailures,
        repeatedAskAttempts: summary.repeatedAskAttempts,
        cardsWonFromOpponents: summary.cardsWonFromOpponents,
        mostTargetedOpponentId: summary.mostTargetedOpponentId,
        mostTargetedOpponentAskCount: summary.mostTargetedOpponentAskCount,
        averageMoveTimeMs:
          summary.timedMoveCount > 0
            ? Math.round(summary.totalMoveTimeMs / summary.timedMoveCount)
            : null,
      };
    });

    return res.status(200).json({
      roomCode: data.code,
      matchDurationMs: gs.matchDurationMs ?? null,
      winner: gs.winner !== undefined ? gs.winner : null,
      tiebreakerWinner: gs.tiebreakerWinner !== undefined ? gs.tiebreakerWinner : null,
      scores: gs.scores || { team1: 0, team2: 0 },
      variant: gs.variant || null,
      declaredSuits,
      playerSummaries,
      mvpPlayerId: mvpCandidate ? mvpCandidate.playerId : null,
    });
  } catch (err) {
    console.error('Unexpected error fetching game summary:', err);
    return res.status(500).json({ error: 'Failed to load game summary' });
  }
});

module.exports = router;
