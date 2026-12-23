/**
 * Literati API client.
 *
 * All communication with the backend Express server goes through this module.
 * Auth strategy:
 *   - Guests:            frontend calls POST /api/auth/guest to obtain a bearer
 *                        token, which is cached in localStorage via backendSession.ts.
 *   - Registered users:  registration via POST /api/auth/register (backend uses
 *                        Supabase Admin API with email_confirm:true — no email gate);
 *                        sign-in via Supabase browser client signInWithPassword().
 *
 * The base URL is controlled by NEXT_PUBLIC_API_URL (defaults to localhost:3012
 * for local development; set to the Railway/Fly.io URL in production).
 */

import { captureApiError, ignoreRetryFailure, type ApiErrorSink } from './apiErrorReport';
import { getCachedToken, saveToken, clearToken } from './backendSession';
import { rememberCreatedRoomSession } from './createdRoomSession';
import { loadGuestSession, reportGuestNameRefusal } from './guestSession';
import { isNameRefusal, loadSafetyAnswer } from './safetyAnswer';
import { isGameSignInSource } from './signInReturn';
import { getSupabaseBrowserClient } from './supabase/client';
import type {
  CreateRoomPayload,
  CreateRoomResponse,
  InviteCodeResponse,
  Room,
} from '@/types/room';
import type { GameSummaryResponse } from '@/types/game';
import type { TauntLibrary, TauntOutcome, TauntSlot } from '@/types/taunts';

export interface VoiceAllowance {
  poolStatus?: 'available' | 'reserved' | 'exhausted';
  remainingSeconds: number;
  totalSeconds: number;
}

export function getVoiceBalance(token: string, signal: AbortSignal): Promise<VoiceAllowance> {
  return apiFetch('/api/voice/balance', { token, signal, cache: 'no-store' });
}

export interface VoiceJoinResponse {
  roomName: string;
  roomUrl: string;
  meetingToken: string;
  expiresAt: string;
}

// ── Config ───────────────────────────────────────────────────────────────────

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3012';
export const HTTP_API_URL = process.env.NEXT_PUBLIC_VERCEL_ENV === 'preview' ? '' : API_URL;

// ── Error class ──────────────────────────────────────────────────────────────

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Raw response body if available */
    public readonly body?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// ── Internal fetch helper ────────────────────────────────────────────────────

const _apiRoutes = [
  '/api/auth/guest', '/api/auth/register', '/api/auth/login', '/api/auth/logout', '/api/auth/refresh', '/api/auth/me',
  '/api/rooms', '/api/rooms/return', '/api/rooms/invite/:inviteCode', '/api/rooms/:code',
  '/api/rooms/:code/abandon', '/api/rooms/:code/voice/join', '/api/voice/balance',
  '/api/stats/game-summary/:code', '/api/stats/leaderboard', '/api/stats/profile/by-username/:username',
  '/api/stats/profile/:id', '/api/taunts/me', '/api/taunts/me/:outcome', '/api/taunts/me/:outcome/:slot',
  '/api/rewards/catalog', '/api/rewards/claim', '/api/rewards/me', '/api/rewards/guest',
  '/api/rewards/equipment', '/api/rewards/seen/:id',
].map(template => ({ template, pattern: new RegExp('^' + template.replace(/:\w+/g, '[^/]+') + '$') }));

export function analyticsApiPath(path: string): string {
  const pathname = path.split(/[?#]/, 1)[0];
  return _apiRoutes.find(route => route.pattern.test(pathname))?.template ?? '/api/:unknown';
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit & { token?: string; report?: ApiErrorSink }
): Promise<T> {
  const { token, report = captureApiError, headers: extraHeaders, ...rest } = init;

  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(extraHeaders as Record<string, string>),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  function _reportFailure(status: number, code?: string) {
    const route = analyticsApiPath(path);
    const expectedMissing = status === 404 && ['/api/rooms/:code', '/api/rooms/invite/:inviteCode',
      '/api/stats/game-summary/:code', '/api/stats/profile/:id', '/api/stats/profile/by-username/:username'].includes(route);
    const expectedQuota = status === 429 && ['/api/rooms/:code/voice/join', '/api/taunts/me/:outcome', '/api/taunts/me/:outcome/:slot'].includes(route);
    const expected = [400, 401, 403, 409, 410, 422].includes(status) || expectedMissing || expectedQuota || code === 'safety_unavailable';
    report(expected ? null : { path: route, status, method: rest.method ?? 'GET' });
  }

  let res: Response;
  report(null);
  try {
    res = await fetch(`${HTTP_API_URL}${path}`, { ...rest, headers });
  } catch (error) {
    if (!rest.signal?.aborted || rest.signal.reason?.name === 'TimeoutError') _reportFailure(0);
    throw error;
  }

  if (!res.ok) {
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    _reportFailure(res.status, (body as { code?: string } | undefined)?.code);
    const message =
      (body as { error?: string } | undefined)?.error ??
      `HTTP ${res.status}`;
    throw new ApiError(res.status, message, body);
  }

  report(null);
  return res.json() as Promise<T>;
}

// ── Guest auth ────────────────────────────────────────────────────────────────

interface GuestAuthResponse {
  token: string;
  session: {
    sessionId: string;
    displayName: string;
    avatarId: string;
    isGuest: true;
    /** Unix ms */
    expiresAt: number;
  };
  validAvatarIds: string[];
  sessionTtlMs: number;
}

// Without a limit, a request that never answers leaves the player on "Reconnecting…" with no button.
const _SESSION_TIMEOUT_MS = 15_000;
// Registering is often the first request a sleeping server gets, and it needs up to a minute to wake.
const _REGISTRATION_TIMEOUT_MS = 60_000;

let _inflightGuestAuth: { key: string; promise: Promise<string>; reports: Set<ApiErrorSink> } | null = null;

/**
 * Return a valid backend bearer token for the given guest display name.
 *
 * If a cached (non-expired) token already exists it is returned immediately.
 * Otherwise the guest is registered with the backend and the returned token
 * is cached for future calls.
 */
export function getGuestBearerToken(
  displayName: string,
  recoveryKey?: string | null,
  report: ApiErrorSink = captureApiError,
): Promise<string> {
  // 1. Check cache — avoids a network round-trip on every action.
  const cached = getCachedToken(displayName, recoveryKey);
  if (cached) return Promise.resolve(cached);

  // 2. Share an in-flight registration. Concurrent callers (React StrictMode
  // double-running an effect, two hooks mounting together) would otherwise
  // each mint their own server session before the first one is cached.
  const answer = loadSafetyAnswer();
  const answeredAt = answer?.answeredAt;
  const key = `${displayName}\u0000${recoveryKey ?? ''}\u0000${answeredAt ?? ''}`;
  if (_inflightGuestAuth?.key === key) {
    _inflightGuestAuth.reports.add(report);
    return _inflightGuestAuth.promise;
  }

  const reports = new Set([report]);
  const promise = apiFetch<GuestAuthResponse>('/api/auth/guest', {
    report: failure => reports.forEach(notify => notify(failure)),
    signal: AbortSignal.timeout(_REGISTRATION_TIMEOUT_MS),
    method: 'POST',
    body: JSON.stringify({
      displayName,
      ...(recoveryKey ? { recoveryKey } : {}),
      ...(answer && { ageGroup: answer.ageGroup, rulesVersion: answer.rulesVersion }),
    }),
  })
    .then((data) => {
      // An answer given while this request was on its way needs a registration of its own.
      if (loadSafetyAnswer()?.answeredAt === answeredAt) saveToken(data.token, data.session.expiresAt, displayName, recoveryKey);
      return data.token;
    })
    .catch((error) => {
      if (isNameRefusal(error)) reportGuestNameRefusal();
      throw error;
    })
    .finally(() => {
      if (_inflightGuestAuth?.promise === promise) _inflightGuestAuth = null;
    });

  _inflightGuestAuth = { key, promise, reports };
  return promise;
}

// The registration is shared, so a caller's signal ends only that caller's wait.
async function _waitForGuestToken(
  displayName: string, recoveryKey?: string | null, signal?: AbortSignal, report?: ApiErrorSink,
): Promise<string> {
  signal?.throwIfAborted();
  const token = getGuestBearerToken(displayName, recoveryKey, report);
  if (!signal) return token;
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      // A retry must not join a registration that already hung.
      if (signal.reason?.name === 'TimeoutError' && _inflightGuestAuth?.promise === token) _inflightGuestAuth = null;
      reject(signal.reason);
    }, { once: true });
    token.then(resolve, reject);
  });
}

/** Invalidate the cached backend token (call on guest logout / name change). */
export function invalidateGuestToken(): void {
  clearToken();
}

// A guest 401 usually means the backend restarted and forgot the session, so register again once.
async function _withGuestRetry<T>(
  token: string,
  guest: { displayName: string; recoveryKey?: string | null },
  send: (token: string) => Promise<T>,
  signal?: AbortSignal,
  report?: ApiErrorSink,
): Promise<T> {
  try {
    return await send(token);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    clearToken();
    const retryToken = await _waitForGuestToken(guest.displayName, guest.recoveryKey, signal, report);
    return send(retryToken);
  }
}

/** Sends a guest's request with nothing in the analytics, and registers again when the server forgot the guest. */
export async function sendAsGuest<T>(
  guest: { displayName: string; recoveryKey: string }, send: (token: string) => Promise<T>,
): Promise<T> {
  const token = await getGuestBearerToken(guest.displayName, guest.recoveryKey, ignoreRetryFailure);
  return _withGuestRetry(token, guest, send, undefined, ignoreRetryFailure);
}

// ── Registered-user auth ──────────────────────────────────────────────────────

export interface RegisterPayload {
  email: string;
  password: string;
  displayName: string;
  avatarId?: string;
}

export interface AuthUserInfo {
  id: string;
  email: string;
  displayName: string;
  avatarId: string | null;
}

export interface RegisterResponse {
  /** Present when account creation also succeeds at auto sign-in. */
  accessToken?: string;
  refreshToken?: string;
  expiresIn?: number;
  user: AuthUserInfo;
  /** Set when account was created but auto sign-in failed (client should login). */
  message?: string;
}

export interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: AuthUserInfo;
}

export interface RefreshResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

/**
 * Create a new registered account (email + password).
 *
 * The backend uses Supabase Admin's createUser with email_confirm: true,
 * so the account is usable IMMEDIATELY — no email verification step.
 * A fresh user_stats row (wins, losses, etc.) is created atomically
 * by the on_auth_user_created database trigger.
 *
 * @throws ApiError on validation failure (400), duplicate email (409),
 *         or server error (500).
 */
export async function registerUser(payload: RegisterPayload): Promise<RegisterResponse> {
  return apiFetch<RegisterResponse>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * Sign in with email and password via the backend.
 * Returns a Supabase JWT access token valid for immediate game access.
 *
 * @throws ApiError on validation failure (400) or bad credentials (401).
 */
export async function loginUser(
  email: string,
  password: string
): Promise<LoginResponse> {
  return apiFetch<LoginResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

/**
 * Invalidate the current registered-user session server-side.
 *
 * @param token  The current Supabase access JWT (Authorization: Bearer).
 * @throws ApiError on 401 (already expired) or 403 (guest token used).
 */
export async function logoutUser(token: string): Promise<void> {
  await apiFetch<{ message: string }>('/api/auth/logout', {
    method: 'POST',
    token,
  });
}

/**
 * Exchange a Supabase refresh token for a new access token.
 * Public endpoint — no Authorization header required.
 *
 * @throws ApiError on 400 (missing/invalid payload) or 401 (token expired).
 */
export async function refreshAccessToken(
  refreshTokenValue: string
): Promise<RefreshResponse> {
  return apiFetch<RefreshResponse>('/api/auth/refresh', {
    method: 'POST',
    body: JSON.stringify({ refreshToken: refreshTokenValue }),
  });
}

// ── Rooms ─────────────────────────────────────────────────────────────────────

/**
 * POST /api/rooms — Create a new private game room.
 *
 * @param payload       Player count and card-removal variant chosen by the host.
 * @param displayName   Guest display name used to obtain a bearer token (guests only).
 * @param bearerToken   Pre-authenticated bearer token for registered users (Supabase
 *                      JWT). When provided the guest-token fetch is skipped entirely.
 *
 * @returns The newly created room record.
 * @throws  ApiError on validation failure, conflict, or server error.
 */
export async function createRoom(
  payload: CreateRoomPayload,
  displayName: string,
  bearerToken?: string,
  recoveryKey?: string | null,
): Promise<CreateRoomResponse> {
  const submitCreateRoom = async (token: string) => {
    const response = await apiFetch<CreateRoomResponse>('/api/rooms', {
      method: 'POST',
      token,
      body: JSON.stringify(payload),
    });
    const { room } = response;
    const hostId = bearerToken ? room.host_user_id : room.host_guest_id;
    if (hostId) {
      rememberCreatedRoomSession({
        roomCode: room.code,
        sessionId: hostId,
        bearerToken: token,
        displayName,
        recoveryKey: recoveryKey ?? null,
      });
    }
    return response;
  };

  // Registered users supply their own Supabase JWT; guests need a backend token.
  if (bearerToken) return submitCreateRoom(bearerToken);
  const token = await getGuestBearerToken(displayName, recoveryKey);
  return _withGuestRetry(token, { displayName, recoveryKey }, submitCreateRoom);
}

// A public page must not wait for a sign-in service that is slow or down.
const _ACCOUNT_CHECK_MS = 2_500;

/** The token of whoever uses this browser, if any. The server needs it to pick the names they may see. */
async function _callerToken(): Promise<string | undefined> {
  if (!isGameSignInSource(window.location.pathname)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooSlow = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), _ACCOUNT_CHECK_MS); });
    const account = await Promise.race([getSupabaseBrowserClient().auth.getSession(), tooSlow]).catch(() => null);
    clearTimeout(timer);
    // Not the guest, whose blocks may have moved to the account that could not be read.
    if (!account || account.error) return undefined;
    if (account.data.session) return account.data.session.access_token;
  }
  const guest = loadGuestSession();
  return (guest && getCachedToken(guest.displayName, guest.sessionId)) ?? undefined;
}

/**
 * GET /api/stats/game-summary/:roomCode
 *
 * Public completed-game summary with per-player declaration and ask metrics.
 */
export async function getGameSummary(roomCode: string, report?: ApiErrorSink): Promise<GameSummaryResponse> {
  return apiFetch<GameSummaryResponse>(`/api/stats/game-summary/${roomCode.toUpperCase()}`, {
    method: 'GET', report, token: await _callerToken(),
  });
}

export async function abandonLobby(code: string, token: string): Promise<void> {
  await apiFetch(`/api/rooms/${code}/abandon`, { method: 'POST', token });
}

/**
 * GET /api/rooms/:code — Fetch room details by 6-char room code.
 * Public endpoint. A page that shows names passes `asCaller`, which tells the server who is asking.
 * `viewerKnown` is true when the server knows the caller, so the names are the ones they may see.
 */
export async function getRoomByCode(
  code: string,
  signal?: AbortSignal,
  report?: ApiErrorSink,
  { asCaller = false } = {},
): Promise<{ room: Room; inviteLink?: string; viewerKnown?: boolean }> {
  const token = asCaller ? await _callerToken() : undefined;
  return apiFetch(`/api/rooms/${code.toUpperCase()}`, { method: 'GET', signal, report, token });
}

/**
 * GET /api/rooms/invite/:inviteCode
 *
 * Resolve a 16-char hex player invite code to room code + metadata.
 * Public endpoint — no auth required.
 *
 * Use this when a player enters their invite code manually in the Join
 * Room flow.  The returned `roomCode` can then be used to navigate to
 * `/room/<roomCode>` or to call `getRoomByCode()` for the full record.
 *
 * @param inviteCode  16-char hex token from the room's invite_code field
 *                    (case-insensitive; will be uppercased before sending).
 *
 * @throws ApiError(400) for an invalid invite code format.
 * @throws ApiError(404) when no matching room is found.
 * @throws ApiError(410) when the room is no longer accepting players.
 */
export async function getRoomByInviteCode(
  inviteCode: string
): Promise<InviteCodeResponse> {
  return apiFetch<InviteCodeResponse>(
    `/api/rooms/invite/${inviteCode.toUpperCase()}`,
    { method: 'GET' }
  );
}

/**
 * POST /api/rooms/:roomCode/voice/join
 *
 * Returns the Daily room URL plus a short-lived meeting token for the
 * authenticated player in the active game.
 */
export async function joinRoomVoice(
  roomCode: string,
  bearerToken: string,
  signal?: AbortSignal,
): Promise<VoiceJoinResponse> {
  return apiFetch<VoiceJoinResponse>(`/api/rooms/${roomCode.toUpperCase()}/voice/join`, {
    method: 'POST',
    token: bearerToken,
    body: JSON.stringify({}),
    signal,
  });
}

// ── Session validation ────────────────────────────────────────────────────────

/**
 * Public identity returned by GET /api/auth/me.
 *
 * Guest:
 *   { isGuest: true,  sessionId, displayName, avatarId }
 *
 * Registered:
 *   { isGuest: false, id, email, displayName, avatarId }
 */
export interface MeResponse {
  isGuest: boolean;
  /** Server-side session UUID (guests only). */
  sessionId?: string;
  /** Supabase user UUID (registered users only). */
  id?: string;
  /** Registered-user email (registered users only). */
  email?: string;
  displayName: string;
  avatarId: string | null;
}

/**
 * Validate a bearer token with the backend by calling GET /api/auth/me.
 *
 * Returns the public identity of the session on success.
 * Throws ApiError(401) if the token is invalid or has expired.
 *
 * Use this on page refresh to confirm that a locally-cached session
 * (guest bearer token from backendSession.ts, or Supabase JWT from
 * AuthContext) is still accepted by the backend before opening the
 * WebSocket connection.
 *
 * @param token  Bearer token (guest opaque token or Supabase JWT).
 * @throws ApiError(401) when the session has expired or is unknown to the server.
 * @throws ApiError(other) on unexpected server errors.
 * @throws Error on network failures.
 */
export async function validateSession(token: string, report?: ApiErrorSink): Promise<MeResponse> {
  return apiFetch<MeResponse>('/api/auth/me', {
    method: 'GET',
    token, report,
    signal: AbortSignal.timeout(_SESSION_TIMEOUT_MS),
  });
}

// ── Stats / Leaderboard ───────────────────────────────────────────────────

export interface LeaderboardEntry {
  rank: number;
  displayName: string;
  avatarId: string | null;
  wins: number;
  losses: number;
  gamesCompleted: number;
  winRate: number;
}

export interface LeaderboardResponse {
  leaderboard: LeaderboardEntry[];
  total: number;
  limit: number;
  offset: number;
}

export async function getLeaderboard(
  limit = 20,
  offset = 0
): Promise<LeaderboardResponse> {
  return apiFetch<LeaderboardResponse>(
    `/api/stats/leaderboard?limit=${limit}&offset=${offset}`,
    { method: 'GET' }
  );
}

export interface PublicProfile {
  displayName: string;
  avatarId: string | null;
  wins: number;
  losses: number;
  gamesCompleted: number;
  gamesPlayed: number;
  declarationsCorrect: number;
  declarationsIncorrect: number;
  /** Total declarations attempted (correct + incorrect + timer-expired). */
  declarationsAttempted: number;
  winRate: number;
}

export interface ProfileResponse {
  profile: PublicProfile;
}

export async function getPublicProfile(userId: string): Promise<ProfileResponse> {
  return apiFetch<ProfileResponse>(`/api/stats/profile/${encodeURIComponent(userId)}`, {
    method: 'GET',
  });
}

/**
 * GET /api/stats/profile/by-username/:username
 *
 * Looks up a player's public profile by their display name (case-insensitive).
 * Use this for public /profile/:username URLs.
 */
export async function getProfileByUsername(username: string): Promise<ProfileResponse> {
  return apiFetch<ProfileResponse>(
    `/api/stats/profile/by-username/${encodeURIComponent(username)}`,
    { method: 'GET', token: await _callerToken() }
  );
}

export interface ReturningRoom {
  code: string;
  destination: 'lobby' | 'game';
}

export async function getReturningRoom(displayName: string, identity: string, codes: string[], accountToken?: string, signal?: AbortSignal) {
  const lookup = (token: string) =>
    apiFetch<{ room: ReturningRoom | null; hosting: boolean; hostedLobby?: string }>('/api/rooms/return', {
      method: 'POST', token, signal, body: JSON.stringify({ codes }),
    });
  if (accountToken) return lookup(accountToken);
  const token = await _waitForGuestToken(displayName, identity, signal);
  return _withGuestRetry(token, { displayName, recoveryKey: identity }, lookup, signal);
}

export function getMyTaunts(token: string, avatarId: string): Promise<TauntLibrary> {
  return apiFetch(`/api/taunts/me?avatarId=${encodeURIComponent(avatarId)}`, { method: 'GET', token, cache: 'no-store' });
}

export function createMyTaunt(token: string, outcome: TauntOutcome,
  body: { text: string; avatarId: string }): Promise<{ slot: TauntSlot }> {
  return apiFetch(`/api/taunts/me/${outcome}`, { method: 'POST', token, body: JSON.stringify(body) });
}

export function saveMyTaunt(token: string, outcome: TauntOutcome, slot: number,
  body: { text: string; avatarId: string }): Promise<{ slot: TauntSlot }> {
  return apiFetch(`/api/taunts/me/${outcome}/${slot}`, { method: 'PUT', token, body: JSON.stringify(body) });
}

export interface RewardProgress {
  total: number;
  catalog: {id:string; kind:'deck'|'avatar'; games:number}[];
  equipped: {avatarId:string; deckId:string};
  owned: string[];
  unseen: string[];
}
export function rewardRequest<T>(path:string, token:string, method='GET', body?:unknown, report?: ApiErrorSink) {
  return apiFetch<T>('/api/rewards/' + path, {token, method, report, body: body === undefined ? undefined : JSON.stringify(body)});
}
