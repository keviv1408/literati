'use strict';

/**
 * Authentication middleware.
 *
 * Supports two mutually-exclusive session types:
 *
 *  1. **Registered user** — presents a Supabase JWT as a Bearer token.
 *     `req.user` is populated with `{ id, email, isGuest: false }`.
 *     Database operations (stats, history, etc.) are permitted.
 *
 *  2. **Guest** — presents the opaque token issued by `POST /api/auth/guest`.
 *     `req.user` is populated with `{ sessionId, displayName, avatarId, answer, isGuest: true }`.
 *     NO database writes are performed for guests anywhere in the application;
 *     middleware consumers MUST check `req.user.isGuest` before any DB call.
 *
 * Middleware variants:
 *   requireAuth          — 401 if unauthenticated (allows guests)
 *   optionalAuth         — attaches user if present; never 401s
 *   requireRegisteredUser — 401 if unauthenticated, 403 if guest
 */

const { getAccountProfile } = require('../sessions/accountProfile');
const { verifyAccountToken } = require('../sessions/verifyAccountToken');
const { getSupabaseClient } = require('../db/supabase');
const { getGuestSession } = require('../sessions/guestSessionStore');
const { readForSocket, withReadSignal } = require('../ws/socketRead');

const OPTIONAL_AUTH_LIMIT_MS = 3000;
const GUEST_TOKEN = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// Helper: extract Bearer token from the Authorization header
// ---------------------------------------------------------------------------

/**
 * @param {import('express').Request} req
 * @returns {string|null}
 */
function extractBearerToken(req) {
  const header = req.headers && req.headers['authorization'];
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

// ---------------------------------------------------------------------------
// Core resolution logic
// ---------------------------------------------------------------------------

/**
 * Attempt to resolve a user from the request's Bearer token.
 *
 * Resolution order:
 *   1. Guest session store — cheap in-memory lookup; avoids a Supabase
 *      network call for the common guest case.
 *   2. Supabase JWT verification — for registered users.
 *
 * Returns `null` when no valid session is found.
 *
 * @param {import('express').Request} req
 * @returns {Promise<Object|null>}
 */
async function resolveUser(req) {
  const token = extractBearerToken(req);
  if (!token) return null;

  // ---- 1. Guest session (in-memory, no DB) --------------------------------
  const guestSession = getGuestSession(token);
  if (guestSession) {
    // Return a safe view — the raw bearer token is never re-exposed.
    return {
      sessionId: guestSession.sessionId,
      displayName: guestSession.displayName,
      avatarId: guestSession.avatarId,
      answer: guestSession.answer,
      isGuest: true,
      // Explicit sentinel: checked by any code path that would otherwise
      // attempt a database write (stats updates, game records, etc.).
      _noDbWrites: true,
    };
  }

  // ---- 2. Supabase JWT verification ----------------------------------------
  const user = await verifyAccountToken(getSupabaseClient(), token);
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    displayName: 'Player',
    avatarId: user.user_metadata?.avatar_id || null,
    isGuest: false,
    _noDbWrites: false,
  };
}

// ---------------------------------------------------------------------------
// Middleware: requireAuth
// ---------------------------------------------------------------------------

/**
 * Requires a valid session (guest or registered).
 * Attaches `req.user` on success; responds 401 on failure.
 *
 * @type {import('express').RequestHandler}
 */
async function requireAuth(req, res, next) {
  try {
    const user = await resolveUser(req);
    if (!user) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'A valid Bearer token is required.',
      });
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

// ---------------------------------------------------------------------------
// Middleware: optionalAuth
// ---------------------------------------------------------------------------

/**
 * Resolves the session if one is present but does NOT reject unauthenticated
 * requests. Sets `req.user` to `null` when no valid session exists, and when
 * the session cannot be checked within 3 seconds.
 *
 * @type {import('express').RequestHandler}
 */
async function optionalAuth(req, res, next) {
  const token = extractBearerToken(req);
  // Supabase cannot know a guest token that this server forgot.
  const isForgotten = GUEST_TOKEN.test(token) && !getGuestSession(token);
  try {
    req.user = isForgotten ? null
      : await readForSocket(null, signal => withReadSignal(signal, () => resolveUser(req)), OPTIONAL_AUTH_LIMIT_MS);
  } catch (err) {
    console.error('[auth] Answered without knowing the caller:', err.message);
    req.user = null;
  }
  next();
}

// ---------------------------------------------------------------------------
// Middleware: requireRegisteredUser
// ---------------------------------------------------------------------------

/**
 * Extends `requireAuth` by also rejecting guest sessions with 403.
 *
 * Use this for any endpoint that writes to the database:
 *   - Updating persistent stats
 *   - Changing account settings
 *   - Any action that should not be available to ephemeral guest identities
 *
 * @type {import('express').RequestHandler}
 */
async function requireRegisteredUser(req, res, next) {
  try {
    const user = await resolveUser(req);
    if (!user) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'A valid Bearer token is required.',
      });
    }
    if (user.isGuest) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'This action requires a registered account.',
      });
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

async function loadPlayerProfile(req, res, next) {
  if (!req.user.isGuest) {
    const { id, displayName, avatarId } = req.user;
    Object.assign(req.user, await getAccountProfile(getSupabaseClient(), id, { displayName, avatarId }));
  }
  next();
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  requireAuth,
  optionalAuth,
  loadPlayerProfile,
  requireRegisteredUser,
  // Exported for testing:
  resolveUser,
  extractBearerToken,
};
