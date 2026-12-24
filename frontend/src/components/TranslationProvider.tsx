'use client';

import { useLayoutEffect, useState, type ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { useSelectedLayoutSegment } from 'next/navigation';
import { i18n, restoreLanguage, showLanguage, t } from '@/lib/i18n';
import { isAndroidBuild } from '@/lib/appPaths';
import { rememberPageLanguage } from '@/lib/errorLanguage';
import { useLanguage } from '@/hooks/useLanguage';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';

// A stalled catalog must not keep the page hidden; the text switches if it arrives later.
const CATALOG_TIMEOUT_MS = 5000;

export default function TranslationProvider({ children }: { children: ReactNode }) {
  const language = useLanguage();
  const segment = useSelectedLayoutSegment();
  const isPublicHome = segment === null && !isAndroidBuild();
  // The review page passes for a missing one until the server has let someone in.
  const isNotFound = segment === '/_not-found' || segment === '_not-found' || segment === 'moderation';
  const { loading } = useAccount();
  const account = useAccountProfile();
  const profileLanguage = account?.profile?.default_language;
  const waiting = loading || Boolean(account && !account.profile && !account.failed);

  const [settled, setSettled] = useState(false);

  useLayoutEffect(() => {
    if (waiting) return;
    let current = true;
    const settle = () => { if (current) setSettled(true); };
    const timer = setTimeout(settle, CATALOG_TIMEOUT_MS);
    void (profileLanguage ? showLanguage(profileLanguage) : restoreLanguage()).then(settle);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [waiting, profileLanguage]);

  useLayoutEffect(() => () => { void restoreLanguage(); }, []);

  useLayoutEffect(() => {
    document.documentElement.lang = language;
    // React must commit the translated labels before the browser reveals them.
    if (settled && !waiting && language === i18n.resolvedLanguage) {
      rememberPageLanguage(language);
      document.documentElement.removeAttribute('data-language-pending');
    }
  }, [language, waiting, settled]);
  return (
    <I18nextProvider i18n={i18n}>
      <title>{isPublicHome ? t('home.pageTitle') : isNotFound ? t('app.notFoundTitle') : t('app.title')}</title>
      <meta name="description" content={isPublicHome ? t('home.description') : t('app.description')} />
      <link rel="manifest" href={language === 'en' ? '/manifest.json' : `/manifest.${language}.json`} />
      {children}
    </I18nextProvider>
  );
}
