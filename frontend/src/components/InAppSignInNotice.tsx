'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { trackEvent } from '@/lib/analytics';
import { t } from '@/lib/i18n';

const NoticeVisit = createContext<RefObject<boolean> | null>(null);

export function SignInNoticeVisit({ children }: { children: ReactNode }) {
  const counted = useRef(false);
  return <NoticeVisit.Provider value={counted}>{children}</NoticeVisit.Provider>;
}

export default function InAppSignInNotice({ visible }: { visible: boolean }) {
  const countedRef = useContext(NoticeVisit);
  const [copied, setCopied] = useState(false);
  const [manualLink, setManualLink] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (visible && countedRef && !countedRef.current) {
      countedRef.current = true;
      trackEvent('signin_in_app_notice_shown');
    }
  }, [visible, countedRef]);

  useEffect(() => {
    if (manualLink) input.current?.select();
  }, [manualLink]);

  async function _copyLink() {
    const link = window.location.href;
    try {
      await navigator.clipboard.writeText(link);
      setManualLink('');
      setCopied(true);
    } catch {
      setCopied(false);
      setManualLink(link);
      input.current?.select();
    }
  }

  return <div className="min-w-0 space-y-2">
    <p>{t('embeddedSignIn.notice')}</p>
    <button type="button" className="min-h-11 rounded-lg border border-sage px-4 py-2" onClick={_copyLink}>
      <span aria-live="polite">{copied ? t('lobby.linkCopied') : t('embeddedSignIn.copy')}</span>
    </button>
    {manualLink && <label className="block text-xs">{t('embeddedSignIn.manual')}
      <input ref={input} readOnly value={manualLink} onFocus={event => event.currentTarget.select()}
        className="block w-full rounded bg-felt-inset p-2 text-base text-paper" />
    </label>}
  </div>;
}
