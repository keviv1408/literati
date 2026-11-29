'use client';

import { useEffect, type ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { useSelectedLayoutSegment } from 'next/navigation';
import { i18n, restoreLanguage, t } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';

export default function TranslationProvider({ children }: { children: ReactNode }) {
  const language = useLanguage();
  const segment = useSelectedLayoutSegment();
  useEffect(restoreLanguage, []);
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);
  return (
    <I18nextProvider i18n={i18n}>
      <title>{t(segment === '/_not-found' || segment === '_not-found' ? 'app.notFoundTitle' : 'app.title')}</title>
      <meta name="description" content={t('app.description')} />
      <link rel="manifest" href={language === 'en' ? '/manifest.json' : `/manifest.${language}.json`} />
      {children}
    </I18nextProvider>
  );
}
