import { clearToken } from './backendSession';

export type AgeGroup = 'under_13' | '13_to_17' | 'adult';

export interface SafetyAnswer {
  ageGroup: Exclude<AgeGroup, 'under_13'>;
  rulesVersion: number;
  /** Unix ms */
  answeredAt: number;
}

export const RULES_VERSION = 1;

const _STORAGE_KEY = 'literati_safety';
const _DAY_MS = 24 * 60 * 60 * 1000;
const _TEEN_ANSWER_MS = 365 * _DAY_MS;

function _read(): Partial<SafetyAnswer & { refusedUntil: number }> | null {
  if (typeof window === 'undefined') return null;
  try {
    return JSON.parse(window.localStorage.getItem(_STORAGE_KEY) ?? 'null');
  } catch {
    return null;
  }
}

export function ageGroupOf(age: number): AgeGroup {
  if (age < 13) return 'under_13';
  return age < 18 ? '13_to_17' : 'adult';
}

/** The answer a guest gave on this device, or null when there is none or it is out of date. */
export function loadSafetyAnswer(): SafetyAnswer | null {
  const { ageGroup, rulesVersion, answeredAt } = _read() ?? {};
  if ((ageGroup !== 'adult' && ageGroup !== '13_to_17') || typeof rulesVersion !== 'number' || typeof answeredAt !== 'number') return null;
  if (rulesVersion < RULES_VERSION) return null;
  if (ageGroup === '13_to_17' && Date.now() - answeredAt >= _TEEN_ANSWER_MS) return null;
  return { ageGroup, rulesVersion, answeredAt };
}

export function isRefusedOnDevice(): boolean {
  return (_read()?.refusedUntil ?? 0) > Date.now();
}

export function saveSafetyAnswer(group: AgeGroup): void {
  const now = Date.now();
  window.localStorage.setItem(_STORAGE_KEY, JSON.stringify(group === 'under_13'
    ? { refusedUntil: now + _DAY_MS }
    : { ageGroup: group, rulesVersion: RULES_VERSION, answeredAt: now }));
  // The cached guest token was issued for the earlier answer.
  clearToken();
}

/** Makes the app ask the next guest on this device. A child's 24 hours go on. */
export function forgetSafetyAnswer(): void {
  if (!isRefusedOnDevice()) window.localStorage.removeItem(_STORAGE_KEY);
  // The cached guest token carries the answer too.
  clearToken();
}

/** The code the server gives with a refusal, for example `suspended`. */
export function safetyCode(error: unknown): string | undefined {
  return (error as { body?: { code?: string } } | null)?.body?.code;
}

export function isNameRefusal(error: unknown): boolean {
  return ['text_refused', 'name_not_allowed'].includes(safetyCode(error) ?? '');
}
