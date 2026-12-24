import { apiFetch } from './api';
import { ignoreRetryFailure } from './apiErrorReport';
import type { AgeGroup } from './safetyAnswer';
import type { ReportKind, ReportReason } from './safetyApi';

/** Names here are the typed ones. All times are ISO strings. */
export interface Person { playerId: string; name: string; isGuest: boolean }

type LineOutcome = 'given' | 'denied';

export interface Report {
  id: string;
  kind: ReportKind;
  reason: ReportReason;
  note: string | null;
  /** Null for a name reported from a profile. */
  roomCode: string | null;
  createdAt: string;
  status: 'open' | 'actioned' | 'dismissed';
  closedAt: string | null;
  /** Null once the reporter's account is deleted. */
  reporter: Person | null;
  evidence: {
    /** The name at the time. */
    name: string;
    line?: { lineId: string; text: string; avatarId: string; outcome: LineOutcome; audioUrl: string };
    voice?: { playerId?: string; isReporter?: true; name: string | null; joinedAt: string; leftAt: string | null }[];
  };
}

export interface QueuePlayer extends Person { reports: Report[] }

export interface Queue {
  alerts: { configured: boolean; lastError: string | null };
  /** Open reports only. Players and their reports are oldest first. */
  players: QueuePlayer[];
}

export interface CaseLine {
  lineId: string;
  text: string;
  avatarId: string;
  outcome: LineOutcome;
  state: 'live' | 'retired' | 'removed';
  audioUrl: string | null;
}

export interface ActiveRestriction {
  id: string;
  kind: 'voice' | 'lines' | 'suspended' | 'name';
  nameKey: string | null;
  /** A removed name as it was typed, or null when no room has it anymore. */
  name: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export type Action = 'remove_name' | 'remove_line' | 'voice_off' | 'lines_off' | 'suspend' | 'lift' | 'dismiss' | 'clear_age';

export interface LogEntry {
  logId: string;
  action: Action;
  note: string;
  createdAt: string;
  moderator: string | null;
  expiresAt: string | null;
}

export interface Case extends Person {
  /** Null for a guest, and for an account without an answer. */
  ageGroup: AgeGroup | null;
  names: { name: string; roomCode: string; lastSeenAt: string }[];
  lines: CaseLine[];
  reports: Report[];
  /** Each active one. Several of one kind can overlap. */
  restrictions: ActiveRestriction[];
  log: LogEntry[];
}

/** Null means until someone lifts it. */
export type Days = 1 | 7 | 30 | null;

export interface ActionRequest {
  playerId: string;
  action: Action;
  note: string;
  reportIds?: string[];
  days?: Days;
  name?: string;
  lineId?: string;
  restrictionId?: string;
}

/** What did not confirm. The rule itself is in force. */
export type Step = 'policy' | 'players' | 'voice' | 'clip' | 'seat';

export interface ActionResult { logId: string; pending: Step[] }

const _READ_TIMEOUT_MS = 15_000;
// The server updates games, calls and storage before it answers.
const _ACTION_TIMEOUT_MS = 30_000;

/** Without a token the server answers 404, as it does to everyone who is not a moderator. */
type Token = string | undefined;

/** Every request goes through here, so none of them reaches the analytics. */
function _send<T>(path: string, token: Token, body?: object, timeout = _READ_TIMEOUT_MS): Promise<T> {
  return apiFetch<T>(`/api/moderation/${path}`, {
    method: body ? 'POST' : 'GET',
    token,
    cache: 'no-store',
    report: ignoreRetryFailure,
    signal: AbortSignal.timeout(timeout),
    ...(body && { body: JSON.stringify(body) }),
  });
}

export const getQueue = (token: Token) => _send<Queue>('queue', token);

export const getCase = (token: Token, playerId: string) => _send<Case>('case', token, { playerId });

export const searchPlayers = async (token: Token, query: { name: string } | { playerId: string }) =>
  (await _send<{ players: Person[] }>('search', token, query)).players;

export const sendAction = (token: Token, request: ActionRequest) =>
  _send<ActionResult>('actions', token, request, _ACTION_TIMEOUT_MS);

export const retryAction = (token: Token, logId: string) =>
  _send<ActionResult>('retry', token, { logId }, _ACTION_TIMEOUT_MS);
