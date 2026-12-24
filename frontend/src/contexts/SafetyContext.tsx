'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BlockDialog, UnblockFailedDialog } from '@/components/safety/BlockDialog';
import ReportDialog from '@/components/safety/ReportDialog';
import SafetyDialog, { type SafetyStep } from '@/components/safety/SafetyDialog';
import { useAccount } from '@/contexts/AccountContext';
import { useGuest } from '@/contexts/GuestContext';
import { useHydrated } from '@/hooks/useHydrated';
import { sendAsGuest } from '@/lib/api';
import { clearToken } from '@/lib/backendSession';
import { loadGuestKey, loadGuestSession, needsGuestName } from '@/lib/guestSession';
import {
  isNameRefusal, isRefusedOnDevice, loadSafetyAnswer, RULES_VERSION, safetyCode, saveSafetyAnswer, type AgeGroup,
} from '@/lib/safetyAnswer';
import {
  blockPlayer, getSafetyPeople, getSafetyState, mergeGuestSafety, saveAccountAnswer, unblockPlayer,
  type Restriction, type RestrictionKind, type SafetyNeed, type SafetyPeopleLists, type SafetyState, type SafetyTarget,
} from '@/lib/safetyApi';
import type { GuestSession } from '@/types/user';

const ANSWER_NEEDED_CODE = 4015;
const SUSPENDED_CODE = 4016;
const _RETRY_MS = 3_000;
// Three seconds would keep running into the server's request limit.
const _LIMITED_RETRY_MS = 30_000;
const _SLOW_CHECK_MS = 2_000;
const _GIVEN_UP = Symbol('given up');
const _MUTED_KEY = 'literati_muted_players';
const _NOBODY: ReadonlySet<string> = new Set();

/** A custom line this player saw or heard. `lineId` is the clip's ID. */
export interface HeardLine {
  lineId: string;
  text: string;
  roomCode?: string;
}

interface Blocks {
  viewer: string | null;
  saved: ReadonlySet<string>;
  /** Changes on their way to the server. They count over a list it sends meanwhile. */
  sending: ReadonlyMap<string, { blocked: boolean }>;
  failed: ReadonlySet<string>;
}

type BlockPrompt = { kind: 'block'; target: SafetyTarget; failed?: boolean; done: (blocked: boolean) => void } | { kind: 'unblockFailed' };

export interface SafetyValue {
  /** What the player still has to do before a room. */
  needs: SafetyNeed;
  ageGroup: AgeGroup | null;
  /** When this device's answer was given, in Unix ms. A guest token from before it is out of date. */
  answeredAt: number | null;
  /** True until the server has said what a signed-in account needs. */
  loading: boolean;
  /** True when `requireReady()` has nothing to ask or check, so a click can go ahead at once. */
  ready: boolean;
  /**
   * Call before anything that leads into a room, never for a game that is already running.
   * Asks for age and rules when needed. False means the player stays where they are, and knows why.
   * Calls made while one is still open share its result.
   */
  requireReady: () => Promise<boolean>;
  /** Saves the answer from the age form, for the device and for a signed-in account. */
  answer: (group: AgeGroup) => Promise<void>;
  /** Reads the account's state again, for example after a rename. */
  refresh: () => Promise<void>;
  /** The server asked for an answer. Resolves to true when it is worth trying again. */
  answerAgain: () => Promise<boolean>;
  /** Tells the player about a suspension. Resolves to true when the server says that it is over. */
  showSuspension: (token: string) => Promise<boolean>;
  /** What keeps this player from voice or from custom lines right now. A suspension keeps them from both. */
  restrictionOn: (use: 'voice' | 'lines') => Restriction | null;
  /** Tells the player that voice is off, at once when that is known, and reads the account's state again. False when it is not off. */
  explainVoiceOff: () => Promise<boolean>;
  /** Runs a room request and handles every safety refusal. Null means it did not go through and the player knows why. */
  guard: <T>(send: () => Promise<T>) => Promise<T | null>;
  blocked: ReadonlySet<string>;
  /** Blocks the server did not save, until the next block or unblock of that person. */
  failedBlocks: ReadonlySet<string>;
  /** People this device does not play in voice. A block or an unblock never changes it. */
  muted: ReadonlySet<string>;
  /** Takes over the server's list of blocked players. */
  syncBlocked: (playerIds: readonly string[]) => void;
  /** Asks first. Resolves to true once the block is saved. */
  block: (target: SafetyTarget) => Promise<boolean>;
  /** Resolves to true once it is saved. */
  unblock: (playerId: string) => Promise<boolean>;
  toggleMute: (playerId: string) => void;
  heardLine: (playerId: string, line: HeardLine) => void;
  /** Takes over the IDs of the custom lines that these players have now. */
  syncLines: (lineIds: Readonly<Record<string, readonly string[]>>) => void;
  /** The last line heard of this player, unless it was gone when their lines were last known. */
  lastLineOf: (playerId: string) => HeardLine | null;
  openReport: (target: SafetyTarget) => void;
  /** Recent and blocked people. Null for a visitor who has never played. */
  loadPeople: () => Promise<SafetyPeopleLists | null>;
}

/** What `useSafety()` gives without a provider: an adult with nothing left to do. */
export const NO_SAFETY_STEPS: SafetyValue = {
  needs: null,
  ageGroup: 'adult',
  answeredAt: null,
  loading: false,
  ready: true,
  requireReady: async () => true,
  answer: async () => {},
  refresh: async () => {},
  answerAgain: async () => false,
  showSuspension: async () => false,
  restrictionOn: () => null,
  explainVoiceOff: async () => false,
  guard: send => send(),
  blocked: _NOBODY,
  failedBlocks: _NOBODY,
  muted: _NOBODY,
  syncBlocked: () => {},
  block: async () => false,
  unblock: async () => false,
  toggleMute: () => {},
  heardLine: () => {},
  syncLines: () => {},
  lastLineOf: () => null,
  openReport: () => {},
  loadPeople: async () => null,
};

const SafetyContext = createContext(NO_SAFETY_STEPS);

function _loadMuted(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(_MUTED_KEY) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []);
  } catch {
    // A list that cannot be read must not take the voice chat down.
    return new Set();
  }
}

function _guestNeeds(guest: GuestSession | null): SafetyNeed {
  if (isRefusedOnDevice()) return 'refused';
  if (!loadSafetyAnswer()) return 'rules';
  return guest && !guest.placeholder && needsGuestName(guest) ? 'name' : null;
}

function _accountNeeds(state: SafetyState | null): SafetyNeed {
  return state?.needs === 'rules' && isRefusedOnDevice() ? 'refused' : state?.needs ?? null;
}

/** The first of these kinds that is running. */
function _restriction(state: SafetyState | null, ...kinds: RestrictionKind[]): Restriction | null {
  for (const kind of kinds) {
    const running = state?.restrictions.find(entry => entry.kind === kind && (entry.expiresAt === null || entry.expiresAt > Date.now()));
    if (running) return { kind, until: running.expiresAt };
  }
  return null;
}

const _without = (ids: ReadonlySet<string>, gone: readonly string[]) => new Set([...ids].filter(id => !gone.includes(id)));

const _status = (error: unknown) => (error as { status?: number } | null)?.status;

function _isPassing(error: unknown): boolean {
  const status = _status(error);
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

// A room request may only be repeated when the server said it did nothing.
function _isUnchecked(error: unknown, waited: boolean): boolean {
  return safetyCode(error) === 'safety_unavailable' || (waited && _status(error) === 429);
}

function _pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

export function SafetyProvider({ children }: { children: ReactNode }) {
  const { session } = useAccount();
  const { guestSession } = useGuest();
  const hydrated = useHydrated();
  const userId = session?.user.id ?? null;
  const token = session?.access_token ?? null;
  const signedIn = useRef<{ id: string; token: string } | null>(null);
  const latest = useRef<{ id: string; state: SafetyState | null } | null>(null);
  const [known, setKnown] = useState<{ id: string; state: SafetyState | null } | null>(null);
  const opening = useRef<Promise<SafetyState> | null>(null);
  const [step, setStep] = useState<SafetyStep | null>(null);
  const checks = useRef(new Set<AbortController>());
  const asking = useRef<Promise<boolean> | null>(null);
  const waiting = useRef<((ready: boolean) => void)[]>([]);
  const shownStep = useRef<SafetyStep | null>(null);
  // The answer lives in localStorage, so saving it has to cause a render.
  const [, setAnswers] = useState(0);
  const viewer = userId ?? guestSession?.sessionId ?? null;
  const [blocks, setBlocks] = useState<Blocks>({ viewer, saved: _NOBODY, sending: new Map(), failed: _NOBODY });
  const [lines, setLines] = useState<ReadonlyMap<string, HeardLine>>(new Map());
  const [ownLines, setOwnLines] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [muted, setMuted] = useState<ReadonlySet<string>>(_loadMuted);
  const [prompts, setPrompts] = useState<BlockPrompt[]>([]);
  const answered = useRef(new WeakSet<BlockPrompt>());
  /** Who waits for an answer to a block question. Another viewer gets a new set. */
  const asked = useRef(new Set<(blocked: boolean) => void>());
  const lastRequest = useRef<Promise<unknown>>(Promise.resolve());
  const [reportTarget, setReportTarget] = useState<SafetyTarget | null>(null);
  if (blocks.viewer !== viewer) {
    setBlocks({ viewer, saved: _NOBODY, sending: new Map(), failed: _NOBODY });
    setLines(new Map());
    setReportTarget(null);
    setPrompts([]);
  }

  useLayoutEffect(() => () => {
    for (const done of asked.current) done(false);
    asked.current = new Set();
  }, [viewer]);

  useLayoutEffect(() => { shownStep.current = step; }, [step]);

  useLayoutEffect(() => {
    signedIn.current = userId && token ? { id: userId, token } : null;
  }, [userId, token]);

  const _remember = useCallback((id: string, state: SafetyState | null) => {
    latest.current = { id, state };
    setKnown(latest.current);
  }, []);

  const _settle = useCallback((ready: boolean) => {
    for (const resolve of waiting.current.splice(0)) resolve(ready);
  }, []);

  const _load = useCallback(async (): Promise<SafetyState> => {
    const { id, token: bearer } = signedIn.current!;
    const saved = await getSafetyState(bearer);
    const onDevice = loadSafetyAnswer();
    // The device may belong to several people, so it never replaces an answer the account already has.
    const state = saved.needs === 'rules' && !saved.ageGroup && onDevice
      ? await saveAccountAnswer(bearer, onDevice.ageGroup, onDevice.rulesVersion)
      : saved;
    _remember(id, state);
    return state;
  }, [_remember]);

  useEffect(() => {
    if (!userId || !signedIn.current) return;
    let active = true;
    async function _open(bearer: string) {
      const guestKey = loadGuestKey();
      // A failed hand-over must not hold the app up. The next open tries again.
      if (guestKey) await mergeGuestSafety(bearer, guestKey).catch(() => {});
      return _load();
    }
    const first = _open(signedIn.current.token);
    opening.current = first;
    first.catch(() => { if (active && latest.current?.id !== userId) _remember(userId, null); })
      .finally(() => { if (opening.current === first) opening.current = null; });
    return () => { active = false; };
  }, [userId, _load, _remember]);

  /**
   * Repeats a request the server could not answer for now, with the reason on screen, until the player gives up.
   * With `slowMs`, the message also appears when a single request takes that long.
   */
  const _repeat = useCallback(async <T,>(
    send: () => Promise<T>, isPassing: (error: unknown, waited: boolean) => boolean, slowMs?: number,
  ): Promise<T | typeof _GIVEN_UP> => {
    const stop = new AbortController();
    checks.current.add(stop);
    const givenUp = new Promise<typeof _GIVEN_UP>(resolve => {
      stop.signal.addEventListener('abort', () => resolve(_GIVEN_UP), { once: true });
    });
    const slow = slowMs === undefined ? undefined
      : setTimeout(() => setStep(current => current ?? { kind: 'checking' }), slowMs);
    try {
      for (let waited = false; ; waited = true) {
        try {
          return await Promise.race([send(), givenUp]);
        } catch (error) {
          if (!isPassing(error, waited)) throw error;
          setStep({ kind: 'checking' });
          await _pause(_status(error) === 429 ? _LIMITED_RETRY_MS : _RETRY_MS, stop.signal);
          if (stop.signal.aborted) return _GIVEN_UP;
        }
      }
    } finally {
      clearTimeout(slow);
      checks.current.delete(stop);
      if (checks.current.size === 0) setStep(current => current?.kind === 'checking' ? null : current);
    }
  }, []);

  const _check = useCallback(async (): Promise<boolean> => {
    const account = signedIn.current;
    let state = latest.current?.id === account?.id ? latest.current?.state ?? null : null;
    // A suspension may be over by now, and only the server knows.
    const wasSuspended = !!_restriction(state, 'suspended');
    if (account && (!state || wasSuspended)) {
      let first = opening.current;
      try {
        const answered = await _repeat(() => {
          const attempt = first ?? _load();
          first = null;
          return attempt;
        }, error => !wasSuspended && _isPassing(error), _SLOW_CHECK_MS);
        if (answered === _GIVEN_UP) return false;
        state = answered;
      } catch {
        // What is known so far stands. The server decides again when the player joins.
      }
    }
    const needs = account ? _accountNeeds(state) : _guestNeeds(null);
    if (needs === 'refused' || needs === 'rules') {
      setStep({ kind: needs });
      return needs === 'rules' && new Promise(resolve => { waiting.current.push(resolve); });
    }
    const suspension = _restriction(state, 'suspended');
    if (suspension) setStep(suspension);
    return !suspension;
  }, [_load, _repeat]);

  const requireReady = useCallback((): Promise<boolean> => {
    asking.current ??= _check().finally(() => { asking.current = null; });
    return asking.current;
  }, [_check]);

  const answer = useCallback(async (group: AgeGroup) => {
    saveSafetyAnswer(group);
    setAnswers(count => count + 1);
    const account = signedIn.current;
    if (account) {
      const state = await _repeat(() => saveAccountAnswer(account.token, group, RULES_VERSION), _isPassing);
      if (state === _GIVEN_UP) return _settle(false);
      _remember(account.id, state);
      // The server knows newer rules than this copy of the app.
      if (_accountNeeds(state) === 'rules') throw new Error('Answer not accepted');
    }
    setStep(null);
    // `requireReady` is the one waiting for this, so asking it would wait forever.
    _settle(await _check());
  }, [_check, _remember, _repeat, _settle]);

  const refresh = useCallback(async () => {
    if (signedIn.current) await _load().catch(() => {});
  }, [_load]);

  const answerAgain = useCallback(async () => {
    if (signedIn.current) latest.current = null;
    else if (loadSafetyAnswer()) {
      // The answer is here, so the token must be one from before it.
      clearToken();
      return true;
    }
    return requireReady();
  }, [requireReady]);

  const showSuspension = useCallback(async (bearer: string) => {
    setStep({ kind: 'suspended', until: undefined });
    const state = await getSafetyState(bearer).catch(() => null);
    if (!state) return false;
    const suspension = _restriction(state, 'suspended');
    if (shownStep.current?.kind === 'suspended') {
      setStep(suspension);
      if (!suspension) _settle(false);
    }
    return !suspension;
  }, [_settle]);

  const explainVoiceOff = useCallback(async () => {
    const _off = () => _restriction(latest.current?.state ?? null, 'suspended', 'voice');
    const known = _off();
    if (known) {
      setStep(known);
      shownStep.current = known;
    }
    await refresh();
    // Closed meanwhile. The microphone must not open after that.
    if (known && shownStep.current !== known) return true;
    const off = _off();
    if (known || off) setStep(off);
    return !!off;
  }, [refresh]);

  const guard = useCallback(async <T,>(send: () => Promise<T>): Promise<T | null> => {
    for (let asked = false; ; asked = true) {
      try {
        const result = await _repeat(send, _isUnchecked);
        return result === _GIVEN_UP ? null : result;
      } catch (error) {
        const code = safetyCode(error);
        // The name step is already open.
        if (isNameRefusal(error)) return null;
        if (code === 'under_13') setStep({ kind: 'refused' });
        else if (code === 'suspended') setStep({ kind: 'suspended', until: (error as { body: { until?: number | null } }).body.until });
        else if (code !== 'rules_required' || asked) throw error;
        else if (await answerAgain()) continue;
        return null;
      }
    }
  }, [_repeat, answerAgain]);

  function _close() {
    for (const check of checks.current) check.abort();
    setStep(null);
    _settle(false);
  }

  async function _answerInDialog(group: AgeGroup) {
    try {
      await answer(group);
    } catch (error) {
      if (shownStep.current?.kind !== 'rules') {
        // The "checking" message took the form's place, so the form comes back with the failure.
        setStep(current => current ?? { kind: 'rules', failed: true });
        _settle(false);
      }
      throw error;
    }
  }

  const _sendAsViewer = useCallback(<T,>(send: (bearer: string) => Promise<T>): Promise<T> => {
    if (signedIn.current) return send(signedIn.current.token);
    const guest = loadGuestSession();
    if (!guest) return Promise.reject(new Error('Nobody to send this for'));
    return sendAsGuest({ displayName: guest.displayName, recoveryKey: guest.sessionId }, send);
  }, []);

  /**
   * One after the other, so a fast unblock cannot overtake its block, nor a list the change after it.
   * Rejects when someone else plays here before the answer is in.
   */
  const _sendInOrder = useCallback(<T,>(send: (bearer: string) => Promise<T>): Promise<T> => {
    const _viewerId = () => signedIn.current?.id ?? loadGuestSession()?.sessionId;
    const asker = _viewerId();
    const _checkAsker = () => { if (_viewerId() !== asker) throw new Error('Someone else plays here now'); };
    const request = lastRequest.current.then(async () => {
      _checkAsker();
      const answer = await _sendAsViewer(send);
      _checkAsker();
      return answer;
    });
    lastRequest.current = request.catch(() => {});
    return request;
  }, [_sendAsViewer]);

  /** Shows the change at once and takes it back when the request fails. */
  const _change = useCallback(async (playerId: string | undefined, isBlocked: boolean, send: (bearer: string) => Promise<unknown>) => {
    const change = { blocked: isBlocked };
    const _update = (saved: boolean) => setBlocks(current => {
      // Another player may have signed in meanwhile, which empties the list.
      if (!playerId || !current.sending.has(playerId)) return current;
      const next = { ...current, saved: new Set(current.saved), sending: new Map(current.sending) };
      const isLatest = next.sending.get(playerId) === change;
      if (isLatest) next.sending.delete(playerId);
      if (saved && isBlocked) next.saved.add(playerId);
      else if (saved) next.saved.delete(playerId);
      else if (isBlocked && isLatest && !next.saved.has(playerId)) next.failed = new Set(current.failed).add(playerId);
      return next;
    });
    if (playerId) setBlocks(current => ({
      ...current, sending: new Map(current.sending).set(playerId, change), failed: _without(current.failed, [playerId]),
    }));
    try {
      await _sendInOrder(send);
      _update(true);
      return true;
    } catch {
      _update(false);
      return false;
    }
  }, [_sendInOrder]);

  const syncBlocked = useCallback((playerIds: readonly string[]) => {
    setBlocks(current => current.saved.size === playerIds.length && playerIds.every(id => current.saved.has(id))
      ? current : { ...current, saved: new Set(playerIds), failed: _without(current.failed, playerIds) });
  }, []);

  const block = useCallback((target: SafetyTarget) => new Promise<boolean>(resolve => {
    const done = (blocked: boolean) => {
      asked.current.delete(done);
      resolve(blocked);
    };
    asked.current.add(done);
    setPrompts(current => [...current, { kind: 'block', target, done }]);
  }), []);

  function _closePrompt(prompt: BlockPrompt): boolean {
    // Two fast presses can both arrive before the dialog is gone.
    if (answered.current.has(prompt)) return false;
    answered.current.add(prompt);
    setPrompts(current => current.filter(open => open !== prompt));
    return true;
  }

  async function _confirmBlock(prompt: Extract<BlockPrompt, { kind: 'block' }>) {
    if (!_closePrompt(prompt)) return;
    const mine = asked.current;
    // The profile page only knows the username, so the mark goes there.
    const saved = await _change(prompt.target.playerId ?? prompt.target.username, true, bearer => blockPlayer(bearer, prompt.target));
    if (saved) prompt.done(true);
    else if (asked.current === mine) setPrompts(current => [...current, { ...prompt, failed: true }]);
  }

  const unblock = useCallback(async (playerId: string) => {
    const mine = asked.current;
    const saved = await _change(playerId, false, bearer => unblockPlayer(bearer, playerId));
    if (!saved && asked.current === mine) setPrompts(current => [...current, { kind: 'unblockFailed' }]);
    return saved;
  }, [_change]);

  const toggleMute = useCallback((playerId: string) => {
    const next = _loadMuted();
    if (!next.delete(playerId)) next.add(playerId);
    setMuted(next);
    window.localStorage.setItem(_MUTED_KEY, JSON.stringify([...next]));
  }, []);

  const heardLine = useCallback((playerId: string, line: HeardLine) => {
    setLines(current => new Map(current).set(playerId, line));
  }, []);
  const syncLines = useCallback((lineIds: Readonly<Record<string, readonly string[]>>) => {
    setOwnLines(current => ({ ...current, ...lineIds }));
  }, []);
  const lastLineOf = useCallback((playerId: string) => {
    const line = lines.get(playerId);
    return line && (ownLines[playerId]?.includes(line.lineId) ?? true) ? line : null;
  }, [lines, ownLines]);
  const openReport = useCallback((target: SafetyTarget) => setReportTarget(target), []);

  const loadPeople = useCallback(async () => {
    if (!signedIn.current && !loadGuestSession()) return null;
    const people = await _sendInOrder(getSafetyPeople);
    syncBlocked(people.blocked.map(person => person.playerId));
    return people;
  }, [_sendInOrder, syncBlocked]);

  const blocked = useMemo(() => {
    if (blocks.sending.size === 0) return blocks.saved;
    const ids = new Set(blocks.saved);
    for (const [id, change] of blocks.sending) {
      if (change.blocked) ids.add(id);
      else ids.delete(id);
    }
    return ids;
  }, [blocks]);

  const mine = userId && known?.id === userId ? known : null;
  const loading = !!userId && !mine;
  let needs: SafetyNeed = null;
  let ageGroup: AgeGroup | null = null;
  const answeredAt = hydrated ? loadSafetyAnswer()?.answeredAt ?? null : null;
  if (userId) {
    needs = _accountNeeds(mine?.state ?? null);
    ageGroup = mine?.state?.ageGroup ?? null;
  } else if (hydrated) {
    needs = _guestNeeds(guestSession);
    ageGroup = loadSafetyAnswer()?.ageGroup ?? null;
  }
  const ready = (!needs || needs === 'name') && (!userId || (!!mine?.state && !_restriction(mine.state, 'suspended')));
  const state = mine?.state ?? null;
  const restrictionOn = useCallback((use: 'voice' | 'lines') => _restriction(state, 'suspended', use), [state]);
  const value = useMemo(
    () => ({
      needs, ageGroup, answeredAt, loading, ready, requireReady, answer, refresh, answerAgain, showSuspension, guard,
      restrictionOn, explainVoiceOff, blocked, failedBlocks: blocks.failed, muted, syncBlocked, block, unblock, toggleMute, heardLine, syncLines, lastLineOf, openReport, loadPeople,
    }),
    [needs, ageGroup, answeredAt, loading, ready, requireReady, answer, refresh, answerAgain, showSuspension, guard,
      restrictionOn, explainVoiceOff, blocked, blocks.failed, muted, syncBlocked, block, unblock, toggleMute, heardLine, syncLines, lastLineOf, openReport, loadPeople],
  );
  const prompt = prompts[0];
  const heard = reportTarget?.playerId ? lastLineOf(reportTarget.playerId) : null;

  return (
    <SafetyContext.Provider value={value}>
      {children}
      {step && <SafetyDialog key={step.kind} step={step} onAnswer={_answerInDialog} onClose={_close} />}
      {reportTarget && <ReportDialog key={`${reportTarget.playerId ?? reportTarget.username}-${reportTarget.roomCode}-${reportTarget.lineId}`}
        target={reportTarget} isAdult={ageGroup === 'adult'} send={_sendAsViewer}
        heard={heard && (heard.roomCode ?? reportTarget.roomCode) === reportTarget.roomCode ? heard : null}
        isBlocked={blocked.has(reportTarget.playerId ?? reportTarget.username ?? '')}
        onBlock={() => { setReportTarget(null); void block(reportTarget); }}
        onClose={() => setReportTarget(null)} />}
      {prompt?.kind === 'block' && <BlockDialog key={`${prompt.target.playerId ?? prompt.target.username}-${!!prompt.failed}`}
        name={prompt.target.name} failed={prompt.failed} onBlock={() => _confirmBlock(prompt)}
        onClose={() => { if (_closePrompt(prompt)) prompt.done(false); }} />}
      {prompt?.kind === 'unblockFailed' && <UnblockFailedDialog onClose={() => _closePrompt(prompt)} />}
    </SafetyContext.Provider>
  );
}

export function useSafety(): SafetyValue {
  return useContext(SafetyContext);
}

/** Handles the two socket close codes that belong to player safety. True when the server says that a suspension is over. */
export function useSafetyStop(stopCode: number | null, token: string | null, retry: () => void): boolean {
  const { answerAgain, showSuspension } = useSafety();
  // A server that asks again right after a fresh answer must not start a loop.
  const asked = useRef(false);
  const [isOver, setIsOver] = useState(false);
  if (isOver && stopCode !== SUSPENDED_CODE) setIsOver(false);
  useEffect(() => {
    // The token goes away for a moment when the player tries again.
    if (stopCode === SUSPENDED_CODE && token) void showSuspension(token).then(setIsOver);
    if (stopCode !== ANSWER_NEEDED_CODE || asked.current) return;
    asked.current = true;
    void answerAgain().then(ready => { if (ready) retry(); });
  }, [stopCode, token, retry, answerAgain, showSuspension]);
  return isOver;
}
