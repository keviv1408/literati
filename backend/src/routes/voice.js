'use strict';

/**
 * Voice join endpoint for Daily-backed in-game calls.
 *
 * POST /api/rooms/:roomCode/voice/join
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const { rateLimitHandler } = require('../middleware/rateLimitHandler');
const { getSupabaseClient } = require('../db/supabase');
const { requireRegisteredUser } = require('../middleware/auth');
const { getGame } = require('../game/gameStore');
const { isVoicePlayer, hasEnoughVoicePlayers } = require('../lib/voicePlayers');
const { joinRoom } = require('../lib/daily');

const router = express.Router();

const voiceJoinLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler('voice-join', 'POST /api/rooms/:roomCode/voice/join'),
  message: { error: 'Too many voice join attempts, please wait' },
  skip: () => process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development',
});

function normalizeRoomCode(roomCode) {
  return String(roomCode || '').trim().toUpperCase();
}

router.post('/:roomCode/voice/join', voiceJoinLimiter, requireRegisteredUser, async (req, res) => {
  const roomCode = normalizeRoomCode(req.params.roomCode);

  if (!/^[A-Z0-9]{6}$/.test(roomCode)) {
    return res.status(400).json({ error: 'Invalid room code format' });
  }

  const game = getGame(roomCode);
  if (game?.status !== 'active') {
    return res.status(409).json({
      error: 'Voice unavailable',
      message: 'Voice is only available while this game is active.',
    });
  }

  const player = game.players.find(
    (candidate) => candidate.playerId === req.user.id && isVoicePlayer(candidate),
  );

  if (!player) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Voice is only available to players in this room.',
    });
  }

  if (game.voiceEnabled !== true || !game.voiceRoomKey || !hasEnoughVoicePlayers(game.players)) {
    return res.status(409).json({
      error: 'Voice unavailable',
      message: 'Voice requires a host-enabled game with at least two signed-in players.',
    });
  }

  const client = new AbortController();
  const disconnect = () => client.abort();
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  try {
    const voiceSession = await joinRoom({
      voiceRoomKey: game.voiceRoomKey,
      userId: player.playerId,
      userName: player.displayName,
    }, client.signal);

    if (client.signal.aborted) return;

    if (voiceSession === null) {
      const { data: poolStatus } = await getSupabaseClient().rpc('voice_pool_status');
      return res.status(429).json({
        error: 'Voice allowance exhausted',
        message: poolStatus === 'exhausted'
          ? 'Literati has used all its voice minutes for this month. You can still play. Voice chat returns next month.'
          : 'There is not enough time left in the monthly voice allowance.',
      });
    }

    return res.status(200).json(voiceSession);
  } catch (error) {
    if (client.signal.aborted) return;
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;

    if (statusCode >= 500) {
      console.error('[voice] Failed to create Daily join session:', error);
    }

    return res.status(statusCode).json({
      error: statusCode === 503 ? 'Voice unavailable' : 'Failed to join voice',
      message:
        statusCode === 503
          ? error.message
          : 'Could not create a voice session right now.',
    });
  } finally {
    res.off('close', disconnect);
  }
});

module.exports = router;
