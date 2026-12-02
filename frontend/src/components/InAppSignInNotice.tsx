import { useEffect, useRef, useState } from 'react';
import { trackEvent } from '@/lib/analytics';
import { t } from '@/lib/i18n';

export default function InAppSignInNotice({ visible }: { visible: boolean }) {
  const counted = useRef(false);
  const [copied, setCopied] = useState(false);
  const [manualLink, setManualLink] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (visible && !counted.current) {
      counted.current = true;
      trackEvent('signin_blocked_in_app_browser');
    }
  }, [visible]);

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
        className="block w-full rounded bg-felt-inset p-2 text-paper" />
    </label>}
  </div>;
}
