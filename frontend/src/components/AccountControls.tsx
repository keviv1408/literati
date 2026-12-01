'use client';

import { t } from '@/lib/i18n';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';

export default function AccountControls({ signInOnly = false, signInLabel, onSignInFailure }: { signInOnly?: boolean; signInLabel?: string; onSignInFailure?: () => void }) {
  const { session, loading } = useAccount();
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
    <section aria-label={t('account.playerAccount')} className="space-y-2 text-sm text-paper">
      <div className="grid">
        {signedIn && <>
          <Link className="flex min-h-11 items-center justify-between rounded-md px-2 hover:bg-felt-hover" href="/settings">
            {t('account.playerSettings')}<span aria-hidden="true">›</span>
          </Link>
          <Link className="flex min-h-11 items-center justify-between rounded-md px-2 hover:bg-felt-hover" href="/stats">
            {t('account.myStats')}<span aria-hidden="true">›</span>
          </Link>
        </>}
        <button type="button" onClick={_changeAccount} disabled={busy || loading}
          className={signedIn
            ? 'mt-1 min-h-11 border-t border-sage/40 px-2 text-start text-paper-muted hover:bg-felt-hover disabled:opacity-60'
            : 'min-h-11 rounded-lg border border-sage px-4 py-2 hover:bg-felt-hover disabled:opacity-60'}>
          {signedIn ? t('account.signOut') : signInLabel ?? t('account.signInWithGoogle')}
        </button>
      </div>
      {messageKey && <p role="alert">{t(messageKey)}</p>}
    </section>
  );
}
