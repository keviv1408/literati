'use client';

import { useId, useState } from 'react';
import AccountControls from './AccountControls';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { siteOrigin } from '@/lib/linkPreview';

export default function LobbyVoiceSignIn({ roomCode, isHost, disabled }: { roomCode: string; isHost: boolean; disabled: boolean }) {
  const [open, setOpen] = useState(() => new URLSearchParams(window.location.search).get('signin') === 'failed');
  const panelId = useId();
  const buttonClass = 'inline-flex min-h-11 items-center rounded-lg border border-sage px-3 text-sm font-semibold hover:bg-felt-hover disabled:opacity-60';

  if (isAndroidBuild()) return <a href={new URL('/settings?room=' + encodeURIComponent(roomCode), siteOrigin).href}
    target="_blank" rel="noopener noreferrer" className={buttonClass}>{t('voice.signInButton')}</a>;

  return <div className="grid justify-items-start gap-2">
    <button type="button" className={buttonClass} disabled={disabled} aria-expanded={open} aria-controls={panelId}
      onClick={() => setOpen(value => !value)}>{t('voice.signInButton')}</button>
    <div id={panelId} hidden={!open} className="w-full space-y-2">
      {open && <>
        <p className="text-xs text-paper-muted">{isHost ? t('voice.guestSignInWarning') : t('voice.memberSignInHelp')}</p>
        <AccountControls signInOnly />
      </>}
    </div>
  </div>;
}
