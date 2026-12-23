import { useSyncExternalStore } from 'react';
import {
  getCase, getQueue, retryAction, searchPlayers, sendAction,
  type Action, type ActionRequest, type ActiveRestriction, type Case, type Days, type Person, type Queue, type Step,
} from '@/lib/moderationApi';
import { safetyCode } from '@/lib/safetyAnswer';

/** An action and what it is about, besides the player. */
export type Task =
  | { action: 'remove_name'; name: string }
  | { action: 'remove_line'; line: { lineId: string; text: string } }
  | { action: 'lift'; restriction: ActiveRestriction }
  | { action: Exclude<Action, 'remove_name' | 'remove_line' | 'lift'> };

/** The open question before an action. */
export interface Draft {
  task: Task;
  days?: Days;
  reportIds: string[];
  /** Restrictions that were there before the question. */
  knownRestrictions: string[];
  /** `unknown`: no answer came, so it may have been saved. `refusedLater`: refused, but an earlier try got no answer. */
  failure: 'notSaved' | 'unknown' | 'refusedLater' | null;
  /** What the case shows may be from before the last action, so it must be read before the next one. */
  needsCase: boolean;
  /** Each answer opens the dialog anew, because a browser can have closed it. */
  answers: number;
}

export type Notice = { kind: 'saved'; task: Task; days?: Days; logId: string } | { kind: 'conflict'; code: string | undefined; mayBeSaved: boolean };

export interface Unconfirmed {
  logId: string;
  person: Person;
  action: Action;
  steps: Step[];
  isRetrying: boolean;
  outcome: 'failed' | 'still' | null;
}

interface Visit {
  moderatorId: string | null;
  /** The first answer decides this. Later refusals only mean that the sign-in is gone. */
  access: 'unknown' | 'failed' | 'denied' | 'open';
  refusedToken: string | null;
  queue: Queue | null;
  queueReadAt: number;
  queueFailed: boolean;
  person: Person | null;
  details: Case | null;
  caseFailure: 'gone' | 'failed' | null;
  /** The typed note of each player, until an action is saved. */
  notes: Record<string, string>;
  draft: Draft | null;
  /** While it is true the case and the question stay: the answer belongs to them. */
  isSending: boolean;
  notice: Notice | null;
  unconfirmed: Unconfirmed[];
}

type Token = string | undefined;

const _NOBODY: Visit = {
  moderatorId: null, access: 'unknown', refusedToken: null, queue: null, queueReadAt: 0, queueFailed: false,
  person: null, details: null, caseFailure: null, notes: {}, draft: null, isSending: false, notice: null, unconfirmed: [],
};

let _visit = _NOBODY;
let _visits = 0;
let _queueReads = 0;
let _caseReads = 0;
const _listeners = new Set<() => void>();

function _set(change: Partial<Visit>) {
  _visit = { ..._visit, ...change };
  _listeners.forEach(listener => listener());
}

/** Ends the visit before it, also when the same moderator comes back. */
function _begin(visit: Visit) {
  _visits += 1;
  _visit = visit;
}

/** What a request holds on to, so that a late answer changes nothing and asks for nothing in a later visit. */
function _thisVisit() {
  const visit = _visits;
  const isOver = () => visit !== _visits;
  return { isOver, set: (change: Partial<Visit>) => { if (!isOver()) _set(change); } };
}

function _subscribe(listener: () => void) {
  _listeners.add(listener);
  return () => {
    _listeners.delete(listener);
    // Losing the session mounts the whole page again, so only leaving the address ends the visit.
    setTimeout(() => {
      if (_listeners.size === 0 && !window.location.pathname.startsWith('/moderation')) _begin(_NOBODY);
    });
  };
}

/** The state of the review page. It lives outside React so that a typed note survives the end of the session. */
export function useVisit(): Visit {
  return useSyncExternalStore(_subscribe, () => _visit, () => _NOBODY);
}

function _status(error: unknown): number {
  return (error as { status?: number } | null)?.status ?? 0;
}

function _isRefusal(error: unknown): boolean {
  return [401, 404].includes(_status(error));
}

/** Asks whether this account may see the page. Once it may, only another account starts over. */
export async function enter(moderatorId: string, token: string) {
  const isNew = _visit.moderatorId !== moderatorId;
  if (!isNew && _visit.access !== 'failed') return;
  _begin(_NOBODY);
  _set({ moderatorId });
  const { set } = _thisVisit();
  try {
    set({ queue: await getQueue(token), queueReadAt: Date.now(), access: 'open' });
  } catch (error) {
    set({ access: _isRefusal(error) ? 'denied' : 'failed' });
  }
}

/** Resolves to true when the server still knows the moderator. */
export async function readQueue(token: Token, { isOver, set } = _thisVisit()): Promise<boolean> {
  if (isOver()) return false;
  const read = ++_queueReads;
  try {
    const queue = await getQueue(token);
    if (read === _queueReads) set({ queue, queueReadAt: Date.now(), queueFailed: false, refusedToken: null });
    return true;
  } catch (error) {
    if (_isRefusal(error)) set({ refusedToken: token ?? null });
    else if (read === _queueReads) set({ queueFailed: true });
    return false;
  }
}

export async function readCase(token: Token, visit = _thisVisit()) {
  const { person } = _visit;
  if (!person || visit.isOver()) return;
  const read = ++_caseReads;
  let change: Partial<Visit>;
  try {
    const details = await getCase(token, person.playerId);
    change = { details, caseFailure: null };
  } catch (error) {
    // A player without a record and a lost sign-in both answer 404. Only the queue tells them apart.
    const isGone = _isRefusal(error) && await readQueue(token, visit);
    change = { caseFailure: isGone ? 'gone' : 'failed' };
  }
  if (read !== _caseReads) return;
  const { draft } = _visit;
  const open = _openReports(change.details);
  visit.set({
    ...change,
    ...(draft && change.details && { draft: { ...draft, needsCase: false, reportIds: draft.reportIds.filter(id => open.includes(id)) } }),
  });
}

function _openReports(details: Case | null | undefined): string[] {
  return details?.reports.filter(report => report.status === 'open').map(report => report.id) ?? [];
}

export function openCase(token: Token, person: Person) {
  if (_visit.isSending) return;
  _set({ person, details: null, caseFailure: null, draft: null, notice: null });
  void readCase(token);
}

export function closeCase() {
  if (_visit.isSending) return;
  _caseReads += 1;
  _set({ person: null, details: null, caseFailure: null, draft: null, notice: null });
}

/** Null when it did not work. */
export async function search(token: Token, text: string): Promise<Person[] | null> {
  const visit = _thisVisit();
  const isId = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text);
  try {
    return await searchPlayers(token, isId ? { playerId: text.toLowerCase() } : { name: text });
  } catch (error) {
    if (_isRefusal(error)) await readQueue(token, visit);
    return null;
  }
}

/** Opens the question for an action, with every open report ticked. */
export function ask(task: Task) {
  if (_visit.isSending) return;
  const knownRestrictions = _visit.details?.restrictions.map(restriction => restriction.id) ?? [];
  _set({
    draft: { task, reportIds: _openReports(_visit.details), knownRestrictions, failure: null, needsCase: _visit.caseFailure !== null, answers: 0 },
    notice: null,
  });
}

export function changeDraft(change: Pick<Partial<Draft>, 'days' | 'reportIds'>) {
  if (_visit.draft) _set({ draft: { ..._visit.draft, ...change } });
}

export function setNote(note: string) {
  if (_visit.person) _set({ notes: { ..._visit.notes, [_visit.person.playerId]: note } });
}

export function closeDraft() {
  if (!_visit.isSending) _set({ draft: null });
}

function _request(playerId: string, note: string, { task, days, reportIds }: Draft): ActionRequest {
  const request = { playerId, action: task.action, note: note.trim() };
  if (task.action === 'lift') return { ...request, restrictionId: task.restriction.id };
  return {
    ...request,
    ...(reportIds.length > 0 && { reportIds }),
    ...(days !== undefined && { days }),
    ...(task.action === 'remove_name' && { name: task.name }),
    ...(task.action === 'remove_line' && { lineId: task.line.lineId }),
  };
}

export async function sendDraft(token: Token) {
  const { draft, person, isSending } = _visit;
  if (!draft || !person || isSending) return;
  const visit = _thisVisit();
  const { set } = visit;
  const { task, days } = draft;
  const wasUnanswered = draft.failure === 'unknown' || draft.failure === 'refusedLater';
  set({ isSending: true });
  let notice: Notice | null = null;
  let failure: Draft['failure'] = null;
  let isStale = true;
  try {
    const { logId, pending } = await sendAction(token, _request(person.playerId, _visit.notes[person.playerId] ?? '', draft));
    set({ notes: { ..._visit.notes, [person.playerId]: '' } });
    if (pending.length > 0) {
      set({ unconfirmed: [..._visit.unconfirmed, { logId, person, action: task.action, steps: pending, isRetrying: false, outcome: null }] });
    }
    notice = { kind: 'saved', task, days, logId };
  } catch (error) {
    const status = _status(error);
    if (status === 409) notice = { kind: 'conflict', code: safetyCode(error), mayBeSaved: wasUnanswered };
    else if (status < 400 || status >= 500) failure = 'unknown';
    else failure = wasUnanswered ? 'refusedLater' : 'notSaved';
    if (failure && failure !== 'notSaved') set({ draft: { ...draft, needsCase: true } });
    // Without a sign-in nothing else would load either.
    if (_isRefusal(error)) isStale = await readQueue(token, visit);
  }
  if (isStale) await Promise.all([readCase(token, visit), readQueue(token, visit)]);
  // The reload may have changed the question.
  set({ isSending: false, notice, draft: failure && { ...(_visit.draft ?? draft), failure, answers: draft.answers + 1 } });
}

/** Stands in for the next try while the draft needs the case. */
export async function readCaseForDraft(token: Token) {
  if (!_visit.draft || _visit.isSending) return;
  const visit = _thisVisit();
  visit.set({ isSending: true });
  await Promise.all([readCase(token, visit), readQueue(token, visit)]);
  const { draft } = _visit;
  visit.set({ isSending: false, draft: draft && { ...draft, answers: draft.answers + 1 } });
}

function _update(logId: string, change: Partial<Unconfirmed>): Partial<Visit> {
  return { unconfirmed: _visit.unconfirmed.map(entry => entry.logId === logId ? { ...entry, ...change } : entry) };
}

export async function retry(token: Token, logId: string) {
  if (_visit.unconfirmed.find(entry => entry.logId === logId)?.isRetrying !== false) return;
  const visit = _thisVisit();
  const { set } = visit;
  set(_update(logId, { isRetrying: true, outcome: null }));
  try {
    const { pending } = await retryAction(token, logId);
    if (pending.length > 0) set(_update(logId, { steps: pending, isRetrying: false, outcome: 'still' }));
    else set({ unconfirmed: _visit.unconfirmed.filter(entry => entry.logId !== logId) });
  } catch (error) {
    if (_isRefusal(error)) await readQueue(token, visit);
    set(_update(logId, { isRetrying: false, outcome: 'failed' }));
  }
}
