'use client';

import { useId, useRef, useState } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { siteOrigin } from '@/lib/linkPreview';
import AccountControls from './AccountControls';

export default function GuestVoiceSignIn() {
  const { keepsGuestSeat } = useAccount();
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const label = (
    <span className="voice-signin-pill">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <rect x="9" y="2" width="6" height="12" rx="3" />
        <path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4m-3 0h6" />
      </svg>
      {t('voice.signInButton')}
    </span>
  );

  if (isAndroidBuild()) {
    return <a className="voice-signin-trigger" href={new URL('/settings', siteOrigin).href}
      target="_blank" rel="noopener noreferrer">{label}</a>;
  }

  return <>
    <button type="button" className="voice-signin-trigger" aria-haspopup="dialog"
      onClick={() => { dialog.current?.showModal(); setOpen(true); }}>{label}</button>
    <dialog ref={dialog} onClose={() => setOpen(false)} className="voice-signin-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}>
      <h2 id={titleId}>{t('voice.lobbyToggle')}</h2>
      {!keepsGuestSeat && <p id={descriptionId}>{t('voice.gameSignInWarning')}</p>}
      {open && <AccountControls signInOnly />}
      <button type="button" className="voice-signin-stay" onClick={() => dialog.current?.close()}>{t('voice.keepPlaying')}</button>
    </dialog>
  </>;
}
