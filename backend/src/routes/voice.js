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
const { canUseVoice, getPolicy } = require('../safety/policy');
const { loadCall, silencedFor } = require('../safety/voiceLimits');

const VOICE_OFF = { error: "You can't use voice chat.", code: 'voice_off' };
const NO_GAME = { error: 'Voice unavailable', message: 'Voice is only available while this game is active.' };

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
    return res.status(409).json(NO_GAME);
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

  try {
    await loadCall(getSupabaseClient(), player.playerId, game.players);
  } catch (error) {
    return res.status(503).json({ error: error.message, code: error.code });
  }
  // It can have ended during the load.
  if (getGame(roomCode) !== game || game.status !== 'active') return res.status(409).json(NO_GAME);
  const mayTalk = () => canUseVoice(getPolicy(player.playerId));
  if (!mayTalk()) return res.status(403).json(VOICE_OFF);
  const silencedNow = () => {
    if (!mayTalk()) throw Object.assign(new Error(VOICE_OFF.error), { code: VOICE_OFF.code });
    return silencedFor(player.playerId, game.players);
  };

  const client = new AbortController();
  const disconnect = () => client.abort();
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  try {
    const voiceSession = await joinRoom({
      voiceRoomKey: game.voiceRoomKey,
      userId: player.playerId,
      silencedNow,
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
    if (error.code === VOICE_OFF.code) return res.status(403).json(VOICE_OFF);
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;

    if (statusCode >= 500) {
      // Not the whole error, because Daily's answer can hold whom this player must not hear.
      console.error('[voice] Failed to create Daily join session:', error.message, error.upstreamStatus ?? '');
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
