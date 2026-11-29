'use client';

import { t } from '@/lib/i18n';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { isAndroidBuild } from '@/lib/appPaths';
import { useAccount } from '@/contexts/AccountContext';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';

export default function AccountControls({ signInOnly = false, onSignInFailure }: { signInOnly?: boolean; onSignInFailure?: () => void }) {
  const { session, loading, displayName } = useAccount();
  const StatsLink = isAndroidBuild() ? 'a' : Link;
  const signedIn = !!session && !signInOnly;
  const [busy, setBusy] = useState(false);
  const [messageKey, setMessageKey] = useState('');

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('signin') === 'failed') {
      setMessageKey('account.googleSignInDidnTFinishYou');
      onSignInFailure?.();
      url.searchParams.delete('signin');
      window.history.replaceState(window.history.state, '', url);
    }
  }, [onSignInFailure]);

  async function _changeAccount() {
    setBusy(true);
    setMessageKey('');
    try {
      const { auth } = getSupabaseBrowserClient();
      if (signedIn) {
        const { error } = await auth.signOut({ scope: 'local' });
        if (error) throw error;
        if (isAndroidBuild()) {
          const { clearGoogleCredential } = await import('@/lib/androidGoogleAuth');
          await clearGoogleCredential();
        }
      } else if (isAndroidBuild()) {
        const { signInWithGoogle } = await import('@/lib/androidGoogleAuth');
        await signInWithGoogle(auth);
      } else {
        const { error } = await auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: new URL('/auth/callback', window.location.origin).href },
        });
        if (error) throw error;
      }
    } catch {
      setMessageKey(signedIn ? 'account.couldnTSignOutTryAgain' : 'account.couldnTStartGoogleSignInTry');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={t('account.playerAccount')} className="space-y-2 text-sm text-emerald-100">
      {signedIn && <p>{t('account.signedInAs', { name: displayName })}</p>}
      <div className="flex items-center justify-center gap-4">
        {signedIn && <StatsLink className="font-semibold underline underline-offset-4" href={isAndroidBuild() ? '/stats.html' : '/stats'}>{t('account.myStats')}</StatsLink>}
        <button type="button" onClick={_changeAccount} disabled={busy || loading}
          className="rounded-lg border border-emerald-700 px-4 py-2 hover:bg-emerald-900 disabled:opacity-60">
          {signedIn ? t('account.signOut') : t('account.signInWithGoogle')}
        </button>
      </div>
      {messageKey && <p role="alert">{t(messageKey)}</p>}
    </section>
  );
}
