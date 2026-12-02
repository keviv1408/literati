'use client';

import { useEffect, useState } from 'react';
import AccountControls from '@/components/AccountControls';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';

const SEEN_KEY = 'literati:lobby-guest-sign-in-tip';
let seenWithoutStorage = false;

export default function LobbyGuestBanner() {
  const [visible, setVisible] = useState(() => {
    if (seenWithoutStorage) return false;
    try {
      return !window.localStorage.getItem(SEEN_KEY);
    } catch {
      return true;
    }
  });
  const [showSignIn, setShowSignIn] = useState(false);

  useEffect(() => {
    if (!visible) return;
    try {
      window.localStorage.setItem(SEEN_KEY, '1');
    } catch {
      seenWithoutStorage = true;
    }
  }, [visible]);

  if (!visible) return null;
  const android = isAndroidBuild();
  return (
    <aside className="rounded-xl border border-sage/40 bg-felt-panel px-4 py-2 text-sm text-paper">
      <div className="flex items-start justify-between gap-2">
        <p className="py-2 text-pretty">{android ? t('voice.guestBannerAndroid') : t('voice.guestBanner')}</p>
        <button type="button" aria-label={t('voice.dismissGuestBanner')} onClick={() => setVisible(false)}
          className="grid size-11 shrink-0 place-items-center rounded-lg text-paper-muted hover:bg-felt-hover focus-visible:outline-2 focus-visible:outline-sage">
          <span aria-hidden="true">✕</span>
        </button>
      </div>
      {!android && (
        <>
          <button type="button" aria-expanded={showSignIn} aria-controls="lobby-guest-sign-in"
            onClick={() => setShowSignIn(open => !open)}
            className="min-h-11 rounded-lg px-2 text-start font-semibold text-sage hover:bg-felt-hover focus-visible:outline-2 focus-visible:outline-sage">
            {t('account.signInWithGoogle')}
          </button>
          <div id="lobby-guest-sign-in" hidden={!showSignIn} className="space-y-2 pb-2">
            <p className="text-pretty text-xs text-paper-muted">{t('voice.guestSignInWarning')}</p>
            {showSignIn && <AccountControls signInOnly signInLabel={t('voice.guestSignInAction')} />}
          </div>
        </>
      )}
    </aside>
  );
}
