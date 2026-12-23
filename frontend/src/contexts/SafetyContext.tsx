'use client';

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import SafetyDialog, { type SafetyStep } from '@/components/safety/SafetyDialog';
import { useAccount } from '@/contexts/AccountContext';
import { useGuest } from '@/contexts/GuestContext';
import { useHydrated } from '@/hooks/useHydrated';
import { clearToken } from '@/lib/backendSession';
import { loadGuestKey, needsGuestName } from '@/lib/guestSession';
import {
  isNameRefusal, isRefusedOnDevice, loadSafetyAnswer, RULES_VERSION, safetyCode, saveSafetyAnswer, type AgeGroup,
} from '@/lib/safetyAnswer';
import { getSafetyState, mergeGuestSafety, saveAccountAnswer, type SafetyNeed, type SafetyState } from '@/lib/safetyApi';
import type { GuestSession } from '@/types/user';

const ANSWER_NEEDED_CODE = 4015;
const SUSPENDED_CODE = 4016;
const _RETRY_MS = 3_000;
// Three seconds would keep running into the server's request limit.
const _LIMITED_RETRY_MS = 30_000;
const _SLOW_CHECK_MS = 2_000;
const _GIVEN_UP = Symbol('given up');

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
  showSuspension: (token: string | null) => Promise<void>;
  /** Runs a room request and handles every safety refusal. Null means it did not go through and the player knows why. */
  guard: <T>(send: () => Promise<T>) => Promise<T | null>;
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
  showSuspension: async () => {},
  guard: send => send(),
};

const SafetyContext = createContext(NO_SAFETY_STEPS);

function _guestNeeds(guest: GuestSession | null): SafetyNeed {
  if (isRefusedOnDevice()) return 'refused';
  if (!loadSafetyAnswer()) return 'rules';
  return guest && !guest.placeholder && needsGuestName(guest) ? 'name' : null;
}

function _accountNeeds(state: SafetyState | null): SafetyNeed {
  return state?.needs === 'rules' && isRefusedOnDevice() ? 'refused' : state?.needs ?? null;
}

/** The end of a running suspension, null for one without an end, undefined for none. */
function _suspendedUntil(state: SafetyState | null): number | null | undefined {
  return state?.restrictions.find(({ kind, expiresAt }) =>
    kind === 'suspended' && (expiresAt === null || expiresAt > Date.now()))?.expiresAt;
}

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
  // The answer lives in localStorage, so saving it has to cause a render.
  const [, setAnswers] = useState(0);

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
    if (account && !state) {
      let first = opening.current;
      try {
        const answered = await _repeat(() => {
          const attempt = first ?? _load();
          first = null;
          return attempt;
        }, _isPassing, _SLOW_CHECK_MS);
        if (answered === _GIVEN_UP) return false;
        state = answered;
      } catch {
        // The server refused to say. It decides again when the player joins.
      }
    }
    const needs = account ? _accountNeeds(state) : _guestNeeds(null);
    if (needs === 'refused' || needs === 'rules') {
      setStep({ kind: needs });
      return needs === 'rules' && new Promise(resolve => { waiting.current.push(resolve); });
    }
    const until = _suspendedUntil(state);
    if (until === undefined) return true;
    setStep({ kind: 'suspended', until });
    return false;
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

  const showSuspension = useCallback(async (bearer: string | null) => {
    setStep({ kind: 'suspended', until: null });
    const state = bearer ? await getSafetyState(bearer).catch(() => null) : null;
    const until = _suspendedUntil(state) ?? null;
    setStep(current => current?.kind === 'suspended' ? { ...current, until } : current);
  }, []);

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
        else if (code === 'suspended') setStep({ kind: 'suspended', until: (error as { body: { until?: number | null } }).body.until ?? null });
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
      // The "checking" message took the form's place, so the form comes back with the failure.
      setStep(current => current ?? { kind: 'rules', failed: true });
      _settle(false);
      throw error;
    }
  }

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
  const ready = (!needs || needs === 'name') && (!userId || (!!mine?.state && _suspendedUntil(mine.state) === undefined));
  const value = useMemo(
    () => ({ needs, ageGroup, answeredAt, loading, ready, requireReady, answer, refresh, answerAgain, showSuspension, guard }),
    [needs, ageGroup, answeredAt, loading, ready, requireReady, answer, refresh, answerAgain, showSuspension, guard],
  );

  return (
    <SafetyContext.Provider value={value}>
      {children}
      {step && <SafetyDialog key={step.kind} step={step} onAnswer={_answerInDialog} onClose={_close} />}
    </SafetyContext.Provider>
  );
}

export function useSafety(): SafetyValue {
  return useContext(SafetyContext);
}

/** Handles the two socket close codes that belong to player safety. */
export function useSafetyStop(stopCode: number | null, token: string | null, retry: () => void) {
  const { answerAgain, showSuspension } = useSafety();
  // A server that asks again right after a fresh answer must not start a loop.
  const asked = useRef(false);
  useEffect(() => {
    if (stopCode === SUSPENDED_CODE) void showSuspension(token);
    if (stopCode !== ANSWER_NEEDED_CODE || asked.current) return;
    asked.current = true;
    void answerAgain().then(ready => { if (ready) retry(); });
  }, [stopCode, token, retry, answerAgain, showSuspension]);
}
