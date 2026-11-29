'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { i18n, restoreLanguage, t, type Language } from '@/lib/i18n';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import { isAndroidBuild } from '@/lib/appPaths';

type Profile = { display_name: string; avatar_id: string | null; default_language: Language | null };
const columns = 'display_name, avatar_id, default_language';
const AccountContext = createContext<{ session: Session | null; loading: boolean }>({
  session: null, loading: false,
});
const ProfileContext = createContext<{
  profile: Profile | null;
  failed: boolean;
  retry: () => void;
  save: (changes: Partial<Profile>) => Promise<void>;
} | null>(null);

function AccountProfileProvider({ id, children }: { id: string; children: ReactNode }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const { data, error } = await getSupabaseBrowserClient().from('user_profiles')
          .select(columns).eq('id', id).single();
        if (error) throw error;
        if (active) setProfile(data);
      } catch {
        if (active) setFailed(true);
      }
    }
    void load();
    return () => { active = false; };
  }, [id, attempt]);

  const language = profile?.default_language;
  useEffect(() => {
    if (!language) return;
    void i18n.changeLanguage(language);
    return restoreLanguage;
  }, [language]);

  async function save(changes: Partial<Profile>) {
    const { data, error } = await getSupabaseBrowserClient().from('user_profiles')
      .update(changes).eq('id', id).select(columns).single();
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
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(!isAndroidBuild());

  useEffect(() => {
    if (isAndroidBuild()) return;
    const { data } = getSupabaseBrowserClient().auth.onAuthStateChange((_event: AuthChangeEvent, next: Session | null) => {
      setSession(next);
      setLoading(false);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  return (
    <AccountContext.Provider value={{ session, loading }}>
      {session ? <AccountProfileProvider key={session.user.id} id={session.user.id}>{children}</AccountProfileProvider> : children}
    </AccountContext.Provider>
  );
}

export function useAccountProfile() {
  return useContext(ProfileContext);
}

export function useAccount() {
  const account = useContext(AccountContext);
  const profile = useAccountProfile()?.profile;
  const user = account.session?.user;
  const metadata = user?.user_metadata;
  const name = [profile?.display_name, metadata?.display_name, metadata?.full_name, metadata?.name, user?.email?.split('@')[0]]
    .find((value): value is string => typeof value === 'string' && !!value.trim());
  const displayName = user ? Array.from(name?.trim() || t('account.player')).slice(0, 20).join('') : null;
  return { ...account, displayName };
}
