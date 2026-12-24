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

export type ReportKind = 'name' | 'line' | 'voice' | 'other';
export const REPORT_REASONS = ['harassment', 'hate', 'threats', 'sexual', 'personal_info', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export interface ReportDetails {
  kind: ReportKind;
  reason: ReportReason;
  note?: string;
  lineId?: string;
}

/** `lineId` is the clip's ID. */
export interface ReportableLine {
  lineId: string;
  text: string;
}

export type RestrictionKind = 'voice' | 'lines' | 'suspended';

/** Something that is off for this player. `until` is in Unix ms, null without an end, undefined while it is not known. */
export interface Restriction {
  kind: RestrictionKind;
  until: number | null | undefined;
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
function _send<T>(method: 'GET' | 'POST', path: string, token?: string, body?: object, signal = AbortSignal.timeout(_TIMEOUT_MS)): Promise<T> {
  return apiFetch<T>(`/api/safety/${path}`, {
    method,
    token,
    cache: 'no-store',
    report: ignoreRetryFailure,
    signal,
    ...(body && { body: JSON.stringify(body) }),
  });
}

/** `AbortSignal.any` does this too, but not in older phones' browsers. */
function _untilTimeoutOr(stop: AbortSignal): AbortSignal {
  const request = new AbortController();
  const _abort = () => request.abort();
  setTimeout(_abort, _TIMEOUT_MS);
  stop.addEventListener('abort', _abort, { once: true });
  if (stop.aborted) _abort();
  return request.signal;
}

export const getSafetyState = (token: string) => _send<SafetyState>('GET', 'me', token);

export const saveAccountAnswer = (token: string, ageGroup: AgeGroup, rulesVersion: number) =>
  _send<SafetyState>('POST', 'agree', token, { ageGroup, rulesVersion });

export const saveAccountName = (token: string, displayName: string) =>
  _send<{ displayName: string }>('POST', 'name', token, { displayName });

export const mergeGuestSafety = (token: string, guestRecoveryKey: string) =>
  _send<unknown>('POST', 'merge-guest', token, { guestRecoveryKey }, AbortSignal.timeout(_MERGE_TIMEOUT_MS));

export const getSafetyPeople = (token: string) => _send<SafetyPeopleLists>('GET', 'people', token);

export const blockPlayer = (token: string, { playerId, username }: SafetyTarget) =>
  _send<{ blocked: boolean }>('POST', 'block', token, playerId ? { playerId } : { username });

export const unblockPlayer = (token: string, playerId: string) =>
  _send<{ blocked: boolean }>('POST', 'unblock', token, { playerId });

export const sendReport = (token: string, { playerId, username, roomCode }: SafetyTarget, details: ReportDetails, stop: AbortSignal) =>
  _send<{ received: boolean }>('POST', 'reports', token, { ...(playerId ? { playerId } : { username }), roomCode, ...details }, _untilTimeoutOr(stop));

export const getReportableLines = async (token: string, { playerId, roomCode }: SafetyTarget) =>
  (await _send<{ lines: ReportableLine[] }>('POST', 'lines', token, { playerId, roomCode })).lines;

export const getSuggestedNames = async () => (await _send<{ names: string[] }>('GET', 'names')).names;
