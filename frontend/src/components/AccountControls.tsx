'use client';

import { t } from '@/lib/i18n';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';

export default function AccountControls({ signInOnly = false, onSignInFailure }: { signInOnly?: boolean; onSignInFailure?: () => void }) {
  const { session, loading, displayName } = useAccount();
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
      const { error } = signedIn
        ? await auth.signOut({ scope: 'local' })
        : await auth.signInWithOAuth({
            provider: 'google',
            options: { redirectTo: new URL('/auth/callback', window.location.origin).href },
          });
      if (error) throw error;
    } catch {
      setMessageKey(signedIn ? 'account.couldnTSignOutTryAgain' : 'account.couldnTStartGoogleSignInTry');
      setBusy(false);
    }
  }

  return (
    <section aria-label={t('account.playerAccount')} className="space-y-2 text-sm text-emerald-100">
      {signedIn && <p>{t('account.signedInAs', { name: displayName })}</p>}
      <div className="flex items-center justify-center gap-4">
        {signedIn && <Link className="font-semibold underline underline-offset-4" href="/stats">{t('account.myStats')}</Link>}
        <button type="button" onClick={_changeAccount} disabled={busy || loading}
          className="rounded-lg border border-emerald-700 px-4 py-2 hover:bg-emerald-900 disabled:opacity-60">
          {signedIn ? t('account.signOut') : t('account.signInWithGoogle')}
        </button>
      </div>
      {messageKey && <p role="alert">{t(messageKey)}</p>}
    </section>
  );
}
