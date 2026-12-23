'use client';

/**
 * useReconnect — validates the stored session against the backend and provides
 * the auth data needed to re-establish a WebSocket connection on page refresh.
 *
 * ── Why this hook exists ────────────────────────────────────────────────────
 * When a player refreshes the browser while inside a room, two separate
 * sessions must be validated before the WebSocket can reconnect:
 *
 * Registered user:
 * Supabase restores the session automatically in AuthContext (getSession
 * auto-refreshes the access token if it is near expiry). This hook then
 * validates the access token with the backend to confirm it is still
 * accepted. If the token is rejected (401) it means both the access token
 * and the refresh token have expired; the user is shown a "session expired"
 * screen and prompted to sign in again.
 *
 * Guest:
 * The backend guest bearer token is stored in localStorage via
 * backendSession.ts with a 24-hour TTL. If the cached token is still
 * within the TTL window, this hook validates it with the backend. If the
 * backend rejects it (e.g. because the server was restarted and lost its
 * in-memory guest-session store), the stale token is cleared and a fresh
 * guest session is created transparently so the player can continue
 * without being shown an error.
 *
 * ── Returned status values ──────────────────────────────────────────────────
 * 'loading' AuthContext is still hydrating the Supabase session.
 * 'reconnecting' Validating the stored session with the backend.
 * 'ready' Session valid; WebSocket can connect.
 * 'session_expired' Registered-user session can no longer be refreshed;
 * sign-in required.
 * 'no_session' No session found; guest has not entered a display name
 * and there is no Supabase session.
 * 'error' Unexpected error (network failure, server unreachable).
 *
 * ── Usage in a room page ────────────────────────────────────────────────────
 * const { status, sessionId, bearerToken, retry } = useReconnect();
 *
 * // Guard the WebSocket hook until the session is validated:
 * useRoomSocket({
 * roomCode,
 * sessionId: status === 'ready' ? sessionId: null,
 * bearerToken: status === 'ready' ? bearerToken: null,
 * });
 */

import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { useEffect, useState, useCallback } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { useGuest } from '@/contexts/GuestContext';
import { useSafety } from '@/contexts/SafetyContext';
import { clearToken, getCachedToken } from '@/lib/backendSession';
import type { CreatedRoomSession } from '@/lib/createdRoomSession';
import { getGuestBearerToken, validateSession, ApiError, type MeResponse } from '@/lib/api';
import { ignoreRetryFailure } from '@/lib/apiErrorReport';
import { needsGuestName } from '@/lib/guestSession';
import { isNameRefusal, safetyCode } from '@/lib/safetyAnswer';

// ── Types ─────────────────────────────────────────────────────────────────────

export type ReconnectStatus =
  | 'loading'           // AuthContext still hydrating
  | 'reconnecting'      // Validating session with backend
  | 'ready'             // Session valid; can connect WebSocket
  | 'session_expired'   // Registered session expired (sign-in required)
  | 'no_session'        // Guest has no display name / not authenticated
  | 'error';            // Network failure or unexpected error

export interface ReconnectResult {
  /** Current validation lifecycle phase. */
  status: ReconnectStatus;
  /**
   * Backend identity for the current session:
   * - Guest: server-side sessionId from the guest session store.
   * - Registered: Supabase user UUID.
   *
   * Null while loading/reconnecting; populated once status === 'ready'.
   */
  sessionId: string | null;
  /**
   * Bearer token for WebSocket authentication (passed as ?token=).
   * - Guest: opaque token from the backend guest session store.
   * - Registered: Supabase JWT access token.
   *
   * Null while loading/reconnecting; populated once status === 'ready'.
   */
  bearerToken: string | null;
  /** True when the session belongs to a guest (no Supabase account). */
  isGuest: boolean;
  /** Display name of the current user. Null until status === 'ready'. */
  displayName: string | null;
  /**
   * Human-readable error for 'session_expired' and 'error' statuses.
   * Null otherwise.
   */
  errorMessage: string | null;
  /** The server's code when it refused this guest, so trying again by itself cannot help. Null otherwise. */
  refusal: string | null;
  /**
   * Re-trigger session validation after a transient error.
   * No-ops while status is already 'loading' or 'reconnecting'.
   */
  retry: () => void;
}

// ── Hook ──────────────────────────────────────────────────────────────────────

const _EMPTY_SESSION = {
  sessionId: null,
  bearerToken: null,
  displayName: null,
  isGuest: false,
  errorMessage: null,
  refusal: null,
};

/** With `needsName`, a guest who never chose a name counts as having no session. */
export function useReconnect(createdHost: CreatedRoomSession | null = null, needsName = false): ReconnectResult {
  useLanguage();
  const { session: account, loading: accountLoading } = useAccount();
  const { guestSession } = useGuest();
  const { answeredAt } = useSafety();
  const accountToken = account?.access_token;
  const guest = needsName && needsGuestName(guestSession) ? null : guestSession;
  const identity = accountToken && account?.user.id ? account.user.id : guest;
  const [source, setSource] = useState(() => ({
    identity,
    accountToken,
    answeredAt,
    fromCreate: !!createdHost && !accountLoading && (typeof identity === 'string'
      ? createdHost.sessionId === identity && createdHost.bearerToken === accountToken
      : !!identity && createdHost.recoveryKey === identity.sessionId && createdHost.displayName === identity.displayName),
  }));
  const [validated, setValidated] = useState<Omit<ReconnectResult, 'retry'> | null>(() =>
    source.fromCreate && createdHost ? {
      status: 'ready',
      sessionId: createdHost.sessionId,
      bearerToken: createdHost.bearerToken,
      displayName: createdHost.displayName,
      isGuest: typeof identity !== 'string',
      errorMessage: null,
      refusal: null,
    } : null
  );
  const [retryCounter, setRetryCounter] = useState(0);

  // The server ties a guest's answer to the token, so a new answer needs a new token.
  const outOfDate = typeof identity !== 'string' && source.answeredAt !== answeredAt;
  if (source.identity !== identity || source.accountToken !== accountToken || outOfDate) {
    setSource({ identity, accountToken, answeredAt, fromCreate: false });
    // Keep a verified account connected while its replacement token is validated.
    if (source.identity !== identity || outOfDate || validated?.status !== 'ready') setValidated(null);
  }

  const retry = useCallback(() => {
    setValidated(null);
    setRetryCounter((count) => count + 1);
  }, []);

  useEffect(() => {
    if (accountLoading || !identity || (source.fromCreate && retryCounter === 0)) return;
    let cancelled = false;

    if (typeof identity === 'string') {
      if (!accountToken) return;
      validateSession(accountToken, ignoreRetryFailure).then(me => {
        if (cancelled) return;
        if (me.isGuest || me.id !== identity) throw new ApiError(401, 'Account mismatch');
        setValidated({
          ..._EMPTY_SESSION,
          status: 'ready',
          sessionId: me.id,
          bearerToken: accountToken,
          displayName: me.displayName,
        });
      }).catch(err => {
        if (cancelled) return;
        const expired = err instanceof ApiError && err.status === 401;
        const transient = !(err instanceof ApiError) || err.status >= 500 || err.status === 429 || err.status === 408;
        setValidated(previous => {
          if (previous?.status === 'ready' && transient) return previous;
          return {
            ..._EMPTY_SESSION,
            status: expired ? 'session_expired' : 'error',
          };
        });
      });
    } else if (identity.displayName) {
      const { displayName: name, sessionId } = identity;
      const _acceptGuest = (bearerToken: string, me?: MeResponse) => {
        if (cancelled) return;
        setValidated({
          status: 'ready',
          sessionId: me?.sessionId ?? null,
          bearerToken,
          displayName: me?.displayName || name,
          isGuest: true,
          errorMessage: null,
          refusal: null,
        });
      };
      const _validateGuest = async () => {
        try {
          const cachedToken = getCachedToken(name, sessionId);
          if (cachedToken) {
            try {
              const me = await validateSession(cachedToken, ignoreRetryFailure);
              _acceptGuest(cachedToken, me);
              return;
            } catch (err) {
              if (cancelled) return;
              if (err instanceof ApiError && err.status === 401) {
                clearToken();
              } else {
                // A transient validation failure still lets the socket try the cached token.
                _acceptGuest(cachedToken);
                return;
              }
            }
          }

          const freshToken = await getGuestBearerToken(name, sessionId, ignoreRetryFailure);
          if (cancelled) return;
          const me = await validateSession(freshToken, ignoreRetryFailure);
          _acceptGuest(freshToken, me);
        } catch (err) {
          if (cancelled) return;
          const refused = isNameRefusal(err) || (err instanceof ApiError && err.status === 403);
          setValidated({
            ..._EMPTY_SESSION,
            status: 'error',
            refusal: refused ? safetyCode(err) ?? null : null,
          });
        }
      };
      _validateGuest();
    }

    return () => { cancelled = true; };
  }, [accountLoading, identity, accountToken, retryCounter, source.fromCreate, source.answeredAt]);

  if (accountLoading) return { ..._EMPTY_SESSION, status: 'loading', retry };
  if (!identity || (typeof identity !== 'string' && !identity.displayName)) {
    return { ..._EMPTY_SESSION, status: 'no_session', retry };
  }
  if (!validated) return { ..._EMPTY_SESSION, status: 'reconnecting', retry };
  const bearerToken = validated.status === 'ready' && !validated.isGuest ? accountToken ?? null : validated.bearerToken;
  let errorMessage = null;
  if (validated.status === 'session_expired') errorMessage = t('session.signInAgain');
  if (validated.status === 'error') {
    errorMessage = typeof identity === 'string' ? t('session.unreachable') : t('session.connectionFailed');
    if (validated.refusal === 'under_13') errorMessage = t('safety.refused');
    else if (validated.refusal === 'suspended') errorMessage = t('safety.suspended.title');
    else if (validated.refusal) errorMessage = t('safety.name.refused');
  }
  return { ...validated, bearerToken, errorMessage, retry };
}
