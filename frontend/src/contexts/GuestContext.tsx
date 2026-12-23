'use client';

/**
 * GuestContext — provides guest session state throughout the app.
 *
 * Consumers can:
 *  - Read the current guest session (null if not set)
 *  - Set a guest display name (persists to localStorage)
 *  - Clear the guest session
 *  - Open the name-entry modal programmatically
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useHydrated } from '@/hooks/useHydrated';
import type { GuestSession } from '@/types/user';
import {
  clearGuestSession,
  loadGuestSession,
  needsGuestName,
  onGuestNameRefusal,
  saveGuestSession,
} from '@/lib/guestSession';

interface GuestContextValue {
  /** Current guest session, or null if the user hasn't set a name */
  guestSession: GuestSession | null;
  /** Whether the name-entry modal should be shown */
  isModalOpen: boolean;
  /** Whether the modal is open because the server refused the last name */
  nameRefused: boolean;
  /**
   * Set the display name and persist the guest session.
   * `placeholder` marks a name the player did not choose, `appMade` one from the server's list.
   * Returns the created session.
   */
  setGuestName: (name: string, placeholder?: boolean, appMade?: boolean) => GuestSession;
  /** Clear the guest session (e.g. when user logs in) */
  clearGuest: () => void;
  /** Open the guest name modal */
  openModal: () => void;
  /** Close the guest name modal (without setting a name) */
  closeModal: () => void;
  /**
   * Ensure the guest has a display name. If not, opens the modal.
   * Resolves to the session once the user submits, or null if dismissed.
   */
  requireGuestName: () => Promise<GuestSession | null>;
}

const GuestContext = createContext<GuestContextValue | null>(null);

export function GuestProvider({ children }: { children: React.ReactNode }) {
  const [savedSession, setGuestSession] = useState(loadGuestSession);
  const guestSession = useHydrated() ? savedSession : null;
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [nameRefused, setNameRefused] = useState(false);
  const pendingResolvers = useRef<Array<(session: GuestSession | null) => void>>([]);

  const _resolvePending = useCallback((session: GuestSession | null) => {
    for (const resolve of pendingResolvers.current.splice(0)) resolve(session);
  }, []);

  useEffect(() => onGuestNameRefusal(() => {
    setNameRefused(true);
    setIsModalOpen(true);
  }), []);

  const setGuestName = useCallback((name: string, placeholder = false, appMade = false): GuestSession => {
    const session = saveGuestSession(name, placeholder, appMade);
    setGuestSession(session);
    setIsModalOpen(false);
    setNameRefused(false);
    _resolvePending(session);
    return session;
  }, [_resolvePending]);

  const clearGuest = useCallback(() => {
    clearGuestSession();
    setGuestSession(null);
    _resolvePending(null);
  }, [_resolvePending]);

  const openModal = useCallback(() => {
    setIsModalOpen(true);
  }, []);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
    setNameRefused(false);
    _resolvePending(null);
  }, [_resolvePending]);

  const requireGuestName = useCallback((): Promise<GuestSession | null> => {
    // If the player already chose a name they may use, resolve immediately
    if (guestSession && !needsGuestName(guestSession)) {
      return Promise.resolve(guestSession);
    }
    // Otherwise open modal and return a promise that resolves when submitted
    setIsModalOpen(true);
    return new Promise<GuestSession | null>((resolve) => {
      pendingResolvers.current.push(resolve);
    });
  }, [guestSession]);

  return (
    <GuestContext.Provider
      value={{
        guestSession,
        isModalOpen,
        nameRefused,
        setGuestName,
        clearGuest,
        openModal,
        closeModal,
        requireGuestName,
      }}
    >
      {children}
    </GuestContext.Provider>
  );
}

export function useGuest(): GuestContextValue {
  const ctx = useContext(GuestContext);
  if (!ctx) {
    throw new Error('useGuest must be used within a GuestProvider');
  }
  return ctx;
}
