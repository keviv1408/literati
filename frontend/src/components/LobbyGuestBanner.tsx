'use client';

import { useEffect, useState } from 'react';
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
    </aside>
  );
}
