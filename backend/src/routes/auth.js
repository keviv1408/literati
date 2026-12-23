'use strict';

/**
 * Authentication routes.
 *
 * POST /api/auth/guest — Create a temporary guest session (no DB writes)
 * DELETE /api/auth/guest — Destroy the caller's guest session
 * GET /api/auth/me — Return the current session's public identity
 * GET /api/auth/avatars — Return valid avatar IDs (public)
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const { rateLimitHandler } = require('../middleware/rateLimitHandler');

const {
  createGuestSession,
  deleteGuestSession,
  updateGuestAnswer,
  guestIdOf,
  displayNameErrors,
  VALID_AVATAR_IDS,
  MIN_RECOVERY_KEY_LENGTH,
  MAX_RECOVERY_KEY_LENGTH,
  SESSION_TTL_MS,
} = require('../sessions/guestSessionStore');
const { isPlainText } = require('../sessions/plainText');
const { getSupabaseClient } = require('../db/supabase');
const { getPolicy, loadPolicies, nameRefusal, setAnswer } = require('../safety/policy');
const { UNDER_13_REFUSAL, answerErrors, newAnswer } = require('../safety/rules');

const { loadPlayerProfile, requireAuth, extractBearerToken } = require('../middleware/auth');

const router = express.Router();

// ---------------------------------------------------------------------------
// Rate limiter for guest session creation
// Prevents a single IP from flooding the in-memory store.
// ---------------------------------------------------------------------------
const guestCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15-minute window
  max: 20,                   // max 20 guest sessions per IP per window
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler('guest-create', 'POST /api/auth/guest'),
  message: {
    error: 'Too Many Requests',
    message: 'Too many guest sessions created from this IP. Please try again later.',
  },
  skip: () => process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development',
});

// ---------------------------------------------------------------------------
// POST /api/auth/guest
// ---------------------------------------------------------------------------

/**
 * Create a temporary, non-persisted guest session.
 *
 * Request body:
 * displayName {string} required — 1–20 characters
 * avatarId {string} optional — one of VALID_AVATAR_IDS; defaults to 'avatar-1'
 * recoveryKey {string} optional — the same key gives the same sessionId
 * ageGroup, rulesVersion optional, both or neither — without them the guest takes no new seat
 *
 * Response 201:
 * {
 * token : string — opaque bearer token; must be sent as
 * "Authorization: Bearer <token>" on every subsequent request
 * session: {
 * sessionId : string
 * displayName: string
 * avatarId : string
 * isGuest : true
 * expiresAt : number — Unix ms; client should re-create the session before this
 * }
 * validAvatarIds: string[] — complete list of allowed avatar identifiers
 * }
 *
 * Errors:
 * 400 — missing or invalid fields; code `name_not_allowed` or `text_refused` for a name the rules refuse
 * 403 — code `under_13`
 * 429 — rate limit exceeded
 *
 * Implementation notes:
 * - The session is stored ONLY in the server's in-memory Map.
 * - No rows are written to Supabase.
 * - Stats tracking is explicitly disabled for guests throughout the
 * application; any code that writes stats MUST check req.user.isGuest
 * (or _noDbWrites) before attempting a database write.
 */
router.post('/guest', guestCreateLimiter, async (req, res) => {
  const { displayName, avatarId, recoveryKey, ageGroup, rulesVersion } = req.body || {};

  // ── Input validation ───────────────────────────────────────────────────────

  const errors = displayNameErrors(displayName);

  // avatarId is optional but must be from the allowed set when provided
  if (avatarId !== undefined && avatarId !== null) {
    if (typeof avatarId !== 'string' || !VALID_AVATAR_IDS.includes(avatarId)) {
      errors.push(
        `avatarId must be one of: ${VALID_AVATAR_IDS.join(', ')}`
      );
    }
  }

  if (recoveryKey !== undefined && recoveryKey !== null) {
    if (typeof recoveryKey !== 'string') {
      errors.push('recoveryKey must be a string');
    } else if (recoveryKey.trim().length < MIN_RECOVERY_KEY_LENGTH) {
      errors.push(`recoveryKey must be at least ${MIN_RECOVERY_KEY_LENGTH} characters`);
    } else if (recoveryKey.trim().length > MAX_RECOVERY_KEY_LENGTH) {
      errors.push(`recoveryKey must be at most ${MAX_RECOVERY_KEY_LENGTH} characters`);
    } else if (!isPlainText(recoveryKey.trim())) {
      errors.push('recoveryKey must be plain text');
    }
  }

  const hasAnswer = ageGroup != null || rulesVersion != null;
  if (hasAnswer) errors.push(...answerErrors({ ageGroup, rulesVersion }));

  if (errors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: errors,
    });
  }

  // ── Age and name rules ─────────────────────────────────────────────────────

  const guestId = recoveryKey ? guestIdOf(recoveryKey) : null;
  if (guestId) {
    try {
      await loadPolicies(getSupabaseClient(), [{ playerId: guestId }]);
    } catch (err) {
      // A running game may need this session. Every new seat checks again, and a removed name stays hidden.
      console.error('[auth] Guest registered without a look at removed names:', err.message);
    }
  }

  // Nothing below waits, so two registrations of one guest cannot leave them with two answers.
  const answer = hasAnswer ? newAnswer({ ageGroup, rulesVersion }) : null;
  if (guestId && answer) {
    updateGuestAnswer(guestId, answer);
    setAnswer(guestId, answer);
  }
  if (ageGroup === 'under_13') return res.status(403).json(UNDER_13_REFUSAL);

  const refusal = nameRefusal(displayName.trim(), { ...getPolicy(guestId), ageGroup });
  if (refusal) return res.status(400).json(refusal);

  // ── Create session ─────────────────────────────────────────────────────────

  try {
    const { token, session } = createGuestSession(displayName, avatarId, recoveryKey, answer);

    return res.status(201).json({
      token,
      session: {
        sessionId: session.sessionId,
        displayName: session.displayName,
        avatarId: session.avatarId,
        isGuest: session.isGuest,
        expiresAt: session.expiresAt,
      },
      validAvatarIds: VALID_AVATAR_IDS,
      // Remind clients how long the session lasts (milliseconds)
      sessionTtlMs: SESSION_TTL_MS,
    });
  } catch (err) {
    // createGuestSession throws on invalid input — shouldn't reach here after
    // the validation block above, but guard just in case.
    return res.status(400).json({
      error: 'Failed to create guest session',
      message: err.message,
    });
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/auth/guest
// ---------------------------------------------------------------------------

/**
 * Explicitly destroy the caller's guest session.
 *
 * The client should call this when the user navigates away or closes the tab,
 * so that the server can immediately free the in-memory slot rather than
 * waiting for the TTL to expire.
 *
 * This endpoint is a no-op (still returns 200) for registered users — it will
 * simply not find a matching guest session to remove.
 *
 * Response 200: { message: 'Guest session ended' }
 * Response 401: No valid Bearer token present
 */
router.delete('/guest', requireAuth, (req, res) => {
  if (req.user.isGuest) {
    const token = extractBearerToken(req);
    if (token) deleteGuestSession(token);
  }
  return res.status(200).json({ message: 'Guest session ended' });
});

// ---------------------------------------------------------------------------
// GET /api/auth/me
// ---------------------------------------------------------------------------

/**
 * Return the public identity of the currently authenticated session.
 *
 * Works for both registered users and guests.
 * Returns null body fields for the identity type that does not apply.
 *
 * Response 200 (guest):
 * {
 * isGuest : true
 * sessionId : string
 * displayName: string
 * avatarId : string
 * }
 *
 * Response 200 (registered):
 * {
 * isGuest : false
 * id : string — Supabase user UUID
 * email : string
 * displayName: string
 * avatarId : string | null
 * }
 *
 * Response 401: No valid session
 */
router.get('/me', requireAuth, loadPlayerProfile, (req, res) => {
  const { user } = req;

  return res.status(200).json({
    isGuest: user.isGuest,
    ...(user.isGuest ? { sessionId: user.sessionId } : { id: user.id, email: user.email }),
    displayName: user.displayName,
    avatarId: user.avatarId,
  });
});

// ---------------------------------------------------------------------------
// GET /api/auth/avatars
// ---------------------------------------------------------------------------

/**
 * Return the list of valid avatar identifiers.
 * Public endpoint — used by the frontend to populate avatar pickers.
 *
 * Response 200: { avatarIds: string[] }
 */
router.get('/avatars', (req, res) => {
  return res.status(200).json({ avatarIds: VALID_AVATAR_IDS });
});



// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = router;
