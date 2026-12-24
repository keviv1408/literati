'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { clearLobbySignInSource, isGameSignInSource, isLobbySignInSource } from '@/lib/signInReturn';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { t, type Language } from '@/lib/i18n';
import { forgetSafetyAnswer } from '@/lib/safetyAnswer';
import { saveAccountName } from '@/lib/safetyApi';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';

type Profile = { display_name: string; nickname_suggestion: string | null; avatar_id: string | null; default_language: Language | null };
// A stalled profile lookup must still let the player enter in the device language.
const PROFILE_TIMEOUT_MS = 8000;
// A session can end without an event, for example when only its cookies are gone.
const _SIGNED_IN_KEY = 'literati_signed_in';
const columns = 'display_name, avatar_id, default_language, nickname_suggestion';
const AccountContext = createContext<{ session: Session | null; loading: boolean; keepsGuestSeat?: boolean }>({
  session: null, loading: false,
});
const ProfileContext = createContext<{
  profile: Profile | null;
  failed: boolean;
  retry: () => void;
  save: (changes: Partial<Omit<Profile, 'nickname_suggestion'>>) => Promise<void>;
} | null>(null);

function AccountProfileProvider({ id, token, children }: { id: string; token: string; children: ReactNode }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const { data, error } = await getSupabaseBrowserClient().from('user_profiles')
          .select(columns).eq('id', id).abortSignal(AbortSignal.timeout(PROFILE_TIMEOUT_MS)).single();
        if (error) throw error;
        if (active) setProfile(data);
      } catch {
        if (active) setFailed(true);
      }
    }
    void load();
    return () => { active = false; };
  }, [id, attempt]);

  async function save({ display_name, ...changes }: Partial<Omit<Profile, 'nickname_suggestion'>>) {
    // The server checks every name before others can see it.
    if (display_name !== undefined) await saveAccountName(token, display_name);
    const table = getSupabaseBrowserClient().from('user_profiles');
    const row = Object.keys(changes).length > 0
      ? table.update(changes).eq('id', id).select(columns)
      : table.select(columns).eq('id', id);
    const { data, error } = await row.single();
    if (error) throw error;
    setProfile(data);
  }
  function retry() {
    setFailed(false);
    setAttempt(value => value + 1);
  }
  return <ProfileContext.Provider value={{ profile, failed, save, retry }}>{children}</ProfileContext.Provider>;
}

export function AccountProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [authSession, setAuthSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  // Keep the guest socket alive when the sign-in tab broadcasts its account.
  const guestGame = isGameSignInSource(pathname);
  const session = guestGame || isLobbySignInSource(pathname) ? null : authSession;

  useEffect(() => clearLobbySignInSource, [pathname]);

  useEffect(() => {
    const { data } = getSupabaseBrowserClient().auth.onAuthStateChange((_event: AuthChangeEvent, next: Session | null) => {
      if (next) localStorage.setItem(_SIGNED_IN_KEY, 'true');
      else if (localStorage.getItem(_SIGNED_IN_KEY)) {
        // Someone else may play as a guest now. Before the state changes, because the guest's screen reads the answer.
        localStorage.removeItem(_SIGNED_IN_KEY);
        forgetSafetyAnswer();
      }
      setAuthSession(next);
      setLoading(false);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  return (
    <AccountContext.Provider value={{ session, loading, keepsGuestSeat: guestGame && !!authSession }}>
      {session ? <AccountProfileProvider key={session.user.id} id={session.user.id} token={session.access_token}>{children}</AccountProfileProvider> : children}
    </AccountContext.Provider>
  );
}

export function useAccountProfile() {
  return useContext(ProfileContext);
}

export function useAccount() {
  const account = useContext(AccountContext);
  const profile = useAccountProfile()?.profile;
  const displayName = account.session ? profile?.display_name?.trim() || t('account.player') : null;
  return { ...account, displayName };
}
