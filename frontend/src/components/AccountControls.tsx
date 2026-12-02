'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useHydrated } from '@/hooks/useHydrated';
import { useAccount } from '@/contexts/AccountContext';
import { trackEvent } from '@/lib/analytics';
import { t } from '@/lib/i18n';
import { isInAppBrowser } from '@/lib/inAppBrowser';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import InAppSignInNotice from './InAppSignInNotice';
import LegalNote from './LegalNote';

interface AccountControlsProps {
  showLegalNote?: boolean;
  signInOnly?: boolean;
  visible?: boolean;
  signInLabel?: string;
  onSignInFailure?: () => void;
}

export default function AccountControls({
  signInOnly = false, visible = true, showLegalNote = false, signInLabel, onSignInFailure,
}: AccountControlsProps) {
  const { session, loading } = useAccount();
  const signedIn = !!session && !signInOnly;
  const [busy, setBusy] = useState(false);
  const [messageKey, setMessageKey] = useState('');
  const hydrated = useHydrated();
  const embedded = hydrated && isInAppBrowser(navigator.userAgent);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('signin') === 'failed') {
      trackEvent('signin_failed', { stage: 'callback' });
      setMessageKey('account.googleSignInDidnTFinishYou');
      onSignInFailure?.();
      url.searchParams.delete('signin');
      window.history.replaceState(window.history.state, '', url);
    }
  }, [onSignInFailure]);

  async function _changeAccount() {
    if (!signedIn) trackEvent('signin_started');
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
      if (!signedIn) trackEvent('signin_failed', { stage: 'start' });
      setMessageKey(signedIn ? 'account.couldnTSignOutTryAgain' : 'account.couldnTStartGoogleSignInTry');
      setBusy(false);
    }
  }

  return (
    <section aria-label={t('account.playerAccount')} className="space-y-2 text-sm text-paper">
      <div className="grid">
        {signedIn && <>
          <Link className="flex min-h-11 items-center justify-between rounded-md px-2 hover:bg-felt-hover" href="/settings">
            {t('home.profile')}<span aria-hidden="true">›</span>
          </Link>
          <Link className="flex min-h-11 items-center justify-between rounded-md px-2 hover:bg-felt-hover" href="/stats">
            {t('account.myStats')}<span aria-hidden="true">›</span>
          </Link>
        </>}
        {embedded && !signedIn && !loading ? (
          <InAppSignInNotice visible={visible} />
        ) : (
          <button type="button" onClick={_changeAccount} disabled={busy || loading || !hydrated}
            className={signedIn
              ? 'mt-1 min-h-11 border-t border-sage/40 px-2 text-start text-paper-muted hover:bg-felt-hover disabled:opacity-60'
              : 'min-h-11 rounded-lg border border-sage px-4 py-2 hover:bg-felt-hover disabled:opacity-60'}>
            {signedIn ? t('account.signOut') : signInLabel ?? t('account.signInWithGoogle')}
          </button>
        )}
      </div>
      {showLegalNote && hydrated && !loading && !session && <LegalNote />}
      {messageKey && <p role="alert">{t(messageKey)}</p>}
    </section>
  );
}
