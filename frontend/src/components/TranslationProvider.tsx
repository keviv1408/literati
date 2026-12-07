'use client';

import { useLayoutEffect, type ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { useSelectedLayoutSegment } from 'next/navigation';
import { i18n, restoreLanguage, t } from '@/lib/i18n';
import { isAndroidBuild } from '@/lib/appPaths';
import { rememberPageLanguage } from '@/lib/errorLanguage';
import { useLanguage } from '@/hooks/useLanguage';
import { useAccount, useAccountProfile } from '@/contexts/AccountContext';

export default function TranslationProvider({ children }: { children: ReactNode }) {
  const language = useLanguage();
  const segment = useSelectedLayoutSegment();
  const isPublicHome = segment === null && !isAndroidBuild();
  const isNotFound = segment === '/_not-found' || segment === '_not-found';
  const { loading } = useAccount();
  const account = useAccountProfile();
  const profileLanguage = account?.profile?.default_language;
  const waiting = loading || Boolean(account && !account.profile && !account.failed);

  useLayoutEffect(() => {
    if (waiting) return;
    if (!profileLanguage) {
      restoreLanguage();
      return;
    }
    void i18n.changeLanguage(profileLanguage);
    return restoreLanguage;
  }, [waiting, profileLanguage]);

  useLayoutEffect(() => {
    document.documentElement.lang = language;
    // React must commit the translated labels before the browser reveals them.
    if (!waiting && language === i18n.resolvedLanguage) {
      rememberPageLanguage(language);
      document.documentElement.removeAttribute('data-language-pending');
    }
  }, [language, waiting, profileLanguage]);
  return (
    <I18nextProvider i18n={i18n}>
      <title>{isPublicHome ? t('home.pageTitle') : isNotFound ? t('app.notFoundTitle') : t('app.title')}</title>
      <meta name="description" content={isPublicHome ? t('home.description') : t('app.description')} />
      <link rel="manifest" href={language === 'en' ? '/manifest.json' : `/manifest.${language}.json`} />
      {children}
    </I18nextProvider>
  );
}
