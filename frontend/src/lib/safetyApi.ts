import { apiFetch } from './api';
import { ignoreRetryFailure } from './apiErrorReport';
import type { AgeGroup } from './safetyAnswer';

/** A person to block or report. The public profile page only knows a username. */
export interface SafetyTarget {
  playerId?: string;
  username?: string;
  name: string;
  roomCode?: string;
  lineId?: string;
}

export interface SafetyPeopleLists {
  recent: { playerId: string; name: string; roomCode: string; lastSeenAt: string }[];
  blocked: { playerId: string; name: string }[];
}

export type SafetyNeed = 'refused' | 'rules' | 'name' | null;

export interface SafetyState {
  ageGroup: AgeGroup | null;
  rulesVersion: number | null;
  needs: SafetyNeed;
  /** Times are Unix ms. Null means no end. */
  restrictions: { kind: string; expiresAt: number | null }[];
}

const _TIMEOUT_MS = 15_000;
const _MERGE_TIMEOUT_MS = 4_000;

/** Every safety request goes through here, so none of them reaches the analytics. */
function _send<T>(method: 'GET' | 'POST', path: string, token?: string, body?: object, timeout = _TIMEOUT_MS): Promise<T> {
  return apiFetch<T>(`/api/safety/${path}`, {
    method,
    token,
    cache: 'no-store',
    report: ignoreRetryFailure,
    signal: AbortSignal.timeout(timeout),
    ...(body && { body: JSON.stringify(body) }),
  });
}

export const getSafetyState = (token: string) => _send<SafetyState>('GET', 'me', token);

export const saveAccountAnswer = (token: string, ageGroup: AgeGroup, rulesVersion: number) =>
  _send<SafetyState>('POST', 'agree', token, { ageGroup, rulesVersion });

export const saveAccountName = (token: string, displayName: string) =>
  _send<{ displayName: string }>('POST', 'name', token, { displayName });

export const mergeGuestSafety = (token: string, guestRecoveryKey: string) =>
  _send<unknown>('POST', 'merge-guest', token, { guestRecoveryKey }, _MERGE_TIMEOUT_MS);

export const getSafetyPeople = (token: string) => _send<SafetyPeopleLists>('GET', 'people', token);

export const blockPlayer = (token: string, { playerId, username }: SafetyTarget) =>
  _send<{ blocked: boolean }>('POST', 'block', token, playerId ? { playerId } : { username });

export const unblockPlayer = (token: string, playerId: string) =>
  _send<{ blocked: boolean }>('POST', 'unblock', token, { playerId });

export const getSuggestedNames = async () => (await _send<{ names: string[] }>('GET', 'names')).names;
