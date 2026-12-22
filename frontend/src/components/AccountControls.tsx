'use client';

import Link from 'next/link';
import Image from 'next/image';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useHydrated } from '@/hooks/useHydrated';
import { useAccount } from '@/contexts/AccountContext';
import { trackEvent } from '@/lib/analytics';
import { isAndroidBuild, settingsPath } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { isInAppBrowser } from '@/lib/inAppBrowser';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import { currentLobbyCode, isGamePage, pastedEmailLink, SIGN_IN_ROOM_COOKIE, signInCallbackUrl } from '@/lib/signInReturn';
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
  const { session, loading, keepsGuestSeat } = useAccount();
  const android = isAndroidBuild();
  const PageLink = android ? 'a' : Link;
  const signedIn = !!session && !signInOnly;
  const [busy, setBusy] = useState(false);
  const [messageKey, setMessageKey] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [emailStep, setEmailStep] = useState<'closed' | 'enter' | 'sent'>('closed');
  const [email, setEmail] = useState('');
  const [verification, setVerification] = useState('');
  const emailId = useId();
  const verificationId = useId();
  const hydrated = useHydrated();
  const embedded = hydrated && isInAppBrowser(navigator.userAgent);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('signin') === 'failed') {
      trackEvent('signin_failed', { stage: 'callback' });
      setMessageKey('account.signInIncomplete');
      onSignInFailure?.();
      url.searchParams.delete('signin');
      window.history.replaceState(window.history.state, '', url);
    }
  }, [onSignInFailure]);

  async function _changeAccount() {
    if (!signedIn) trackEvent('signin_started');
    setBusy(true);
    setMessageKey('');
    let tab: Window | null = null;
    try {
      const { auth } = getSupabaseBrowserClient();
      if (signedIn) {
        const { error } = await auth.signOut({ scope: 'local' });
        if (error) throw error;
        if (android) {
          const { clearGoogleCredential } = await import('@/lib/androidGoogleAuth');
          await clearGoogleCredential();
        }
        setBusy(false);
        return;
      }
      if (android) {
        const { signInWithGoogle } = await import('@/lib/androidGoogleAuth');
        await signInWithGoogle(auth);
        setBusy(false);
        return;
      }
      if (currentLobbyCode() || isGamePage()) {
        tab = window.open('about:blank', '_blank');
        if (tab) tab.opener = null;
        else if (isGamePage()) throw new Error('A redirect would leave the table');
      }
      const { data, error } = await auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: signInCallbackUrl(), ...(tab && { skipBrowserRedirect: true }) },
      });
      if (error) throw error;
      if (tab && data.url) {
        tab.location.replace(data.url);
        setBusy(false);
      }
    } catch {
      tab?.close();
      if (!signedIn) trackEvent('signin_failed', { stage: 'start' });
      setMessageKey(signedIn ? 'account.couldnTSignOutTryAgain' : 'account.couldnTStartGoogleSignInTry');
      setBusy(false);
    }
  }

  async function _sendLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessageKey('');
    trackEvent('signin_started');
    try {
      const { error } = await getSupabaseBrowserClient().auth.signInWithOtp({
        email: email.trim(),
        options: { emailRedirectTo: signInCallbackUrl(), shouldCreateUser: true },
      });
      if (error) throw error;
      setVerification('');
      setEmailStep('sent');
    } catch {
      trackEvent('signin_failed', { stage: 'start' });
      setMessageKey('account.emailSendFailed');
    } finally {
      setBusy(false);
    }
  }

  async function _verifyEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessageKey('');
    try {
      const value = verification.trim();
      const link = pastedEmailLink(value);
      if (link) {
        if (!isGamePage()) {
          window.location.assign(link.href);
          return;
        }
        const tab = window.open('about:blank', '_blank');
        if (!tab) throw new Error('The browser blocked the new tab');
        tab.opener = null;
        tab.location.replace(link.href);
        setBusy(false);
        return;
      }
      if (!/^\d{6,10}$/.test(value)) throw new Error();
      const { data, error } = await getSupabaseBrowserClient().auth.verifyOtp({
        email: email.trim(), token: value, type: 'email',
      });
      if (error || !data.session) throw new Error();
      if (isGamePage()) return;
      const room = currentLobbyCode();
      document.cookie = `${SIGN_IN_ROOM_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
      window.location.replace(room ? `/auth/return/${room}` : '/');
    } catch {
      setMessageKey('account.verificationFailed');
      setBusy(false);
    }
  }

  if (keepsGuestSeat) return <p role="status" className="text-sm text-paper">{t('account.signedInGuestSeat')}</p>;

  const buttonClass = 'flex min-h-11 items-center justify-center gap-3 rounded-lg border border-sage px-3 py-2 font-medium hover:bg-felt-hover disabled:opacity-60';
  return (
    <section aria-label={t('account.playerAccount')} className="space-y-2 text-sm text-paper">
      <div className="grid">
        {signedIn && <>
          <PageLink className="flex min-h-11 items-center justify-between rounded-md px-2 hover:bg-felt-hover" href={settingsPath()}>
            {t('home.profile')}<span aria-hidden="true">›</span>
          </PageLink>
          <PageLink className="flex min-h-11 items-center justify-between rounded-md px-2 hover:bg-felt-hover" href={android ? '/stats.html' : '/stats'}>
            {t('account.myStats')}<span aria-hidden="true">›</span>
          </PageLink>
        </>}
        {signedIn ? (
          <button type="button" onClick={_changeAccount} disabled={busy || loading || !hydrated}
            className="mt-1 min-h-11 rounded-lg border border-sage/40 px-2 text-start text-paper-muted hover:bg-felt-hover disabled:opacity-60">
            {t('account.signOut')}
          </button>
        ) : embedded && !loading ? <InAppSignInNotice visible={visible} />
          : signInLabel && !choosing ? (
            <button type="button" className={buttonClass} disabled={loading || !hydrated}
              onClick={() => setChoosing(true)}>{signInLabel}</button>
          ) : <div className="grid gap-2">
            {hydrated && isGamePage() && <p>{t('account.keepSeat')}</p>}
            <button type="button" onClick={_changeAccount} disabled={busy || loading || !hydrated}
              className={buttonClass + ' border-[#747775] bg-white text-[#1f1f1f] hover:bg-[#f2f2f2]'}>
              <Image unoptimized src="/icons/google-g.svg" width="20" height="20" alt="" />
              {t('account.signInWithGoogle')}
            </button>
            {!android && (emailStep === 'closed' ? (
              <button type="button" className={buttonClass} disabled={busy || loading || !hydrated}
                onClick={() => setEmailStep('enter')}>
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                  <rect x="2.5" y="4.5" width="19" height="15" rx="3" /><path d="m4 7 8 6 8-6" />
                </svg>
                {t('account.signInWithEmail')}
              </button>
            ) : emailStep === 'enter' ? (
              <form className="grid gap-2" onSubmit={_sendLink}>
                <label htmlFor={emailId}>{t('account.emailAddress')}</label>
                <input id={emailId} type="email" name="email" autoComplete="email" required autoFocus
                  value={email} onChange={event => setEmail(event.target.value)} disabled={busy}
                  className="min-h-11 min-w-0 rounded-lg border border-sage bg-felt-inset px-3 text-base" />
                <button className={buttonClass} type="submit" disabled={busy || !email.trim()}>{t('account.sendLink')}</button>
              </form>
            ) : <>
              <p role="status">{t('account.checkEmail', { email: email.trim() })}</p>
              <form className="grid gap-2" onSubmit={_verifyEmail}>
                <label htmlFor={verificationId}>{t('account.codeOrLink')}</label>
                <input id={verificationId} type="text" autoComplete="one-time-code" autoCapitalize="none"
                  spellCheck={false} required value={verification} disabled={busy}
                  onChange={event => setVerification(event.target.value)}
                  className="min-h-11 min-w-0 rounded-lg border border-sage bg-felt-inset px-3 text-base" />
                <button className={buttonClass} type="submit" disabled={busy || !verification.trim()}>{t('account.verifyEmail')}</button>
              </form>
              <button type="button" className={buttonClass} disabled={busy}
                onClick={() => { setEmailStep('enter'); setMessageKey(''); }}>{t('account.changeEmail')}</button>
            </>)}
          </div>}
      </div>
      {showLegalNote && hydrated && !loading && !session && <LegalNote />}
      {messageKey && <p role="alert">{t(messageKey)}</p>}
    </section>
  );
}
