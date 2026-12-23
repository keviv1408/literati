/**
 * Guest session persistence utilities.
 * Guest sessions are stored in localStorage so the display name
 * survives page refreshes within the same browser session.
 */

import type { GuestSession } from '@/types/user';
import { loadSafetyAnswer } from './safetyAnswer';

const STORAGE_KEY = 'literati_guest_session';

/** Generate a simple random session ID (no external dependency needed) */
function generateSessionId(): string {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function _readStoredGuest(): GuestSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GuestSession;
    // Basic shape validation
    if (
      parsed.type === 'guest' &&
      typeof parsed.displayName === 'string' &&
      typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function loadGuestSession(): GuestSession | null {
  const saved = _readStoredGuest();
  return saved?.displayName.trim() ? saved : null;
}

/** The browser's guest key, also when the guest has no usable name. */
export function loadGuestKey(): string | null {
  return _readStoredGuest()?.sessionId ?? null;
}

/** Whether this guest still has to choose the name other players will see. */
export function needsGuestName(session: GuestSession | null): boolean {
  if (!session || session.placeholder) return true;
  return !session.appMade && loadSafetyAnswer()?.ageGroup === '13_to_17';
}

const _refusalListeners = new Set<() => void>();

/** Calls the listener whenever the server refuses the guest's name. Returns the unsubscribe function. */
export function onGuestNameRefusal(listener: () => void): () => void {
  _refusalListeners.add(listener);
  return () => { _refusalListeners.delete(listener); };
}

export function reportGuestNameRefusal(): void {
  _refusalListeners.forEach(listener => listener());
}

/** Saves the name. The key stays the same for every rename, so the guest keeps their seat and progress. */
export function saveGuestSession(displayName: string, placeholder = false, appMade = false): GuestSession {
  const saved = _readStoredGuest();
  const session: GuestSession = {
    type: 'guest',
    displayName: displayName.trim(),
    sessionId: saved?.sessionId ?? generateSessionId(),
    createdAt: saved?.createdAt ?? Date.now(),
    ...(placeholder && { placeholder }),
    ...(appMade && { appMade }),
  };
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  }
  return session;
}

export function clearGuestSession(): void {
  if (typeof window !== 'undefined') {
    window.localStorage.removeItem(STORAGE_KEY);
  }
}
