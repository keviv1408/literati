'use client';

import { restoreErrorLanguage } from '@/lib/errorLanguage';
import { t } from '@/lib/i18n';
import { useHydrated } from '@/hooks/useHydrated';
import { useLanguage } from '@/hooks/useLanguage';
import { useEffect, useLayoutEffect, type CSSProperties } from 'react';
import { trackException } from '@/lib/analytics';
import { claimChunkReload } from '@/lib/chunkReload';
import { supportMail } from '@/lib/supportMail';

// Styled here and linked plainly: the app's stylesheet or router may be what failed.
const _PAGE: CSSProperties = {
  margin: 0, minHeight: '100vh', padding: '1rem', boxSizing: 'border-box',
  display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '1rem',
  background: '#102f29', color: '#f6efda', fontFamily: 'system-ui, sans-serif', textAlign: 'center',
};
const _ACTION: CSSProperties = {
  minWidth: '13rem', padding: '.75rem 1.25rem', boxSizing: 'border-box', borderRadius: '.75rem',
  border: '1px solid currentColor', background: 'none', color: 'inherit',
  font: '600 1rem/1.25 system-ui, sans-serif', textDecoration: 'none', cursor: 'pointer',
};

export default function GlobalError({ error }: Readonly<{ error: Error & { digest?: string } }>) {
  const language = useLanguage();
  const path = useHydrated() ? window.location.pathname : '';
  useLayoutEffect(restoreErrorLanguage, []);
  // The root boundary swallows render errors, so exception autocapture never sees them.
  useEffect(() => {
    trackException(error);
    if (claimChunkReload(error)) window.location.reload();
  }, [error]);

  return (
    <html lang={language}>
      <body style={_PAGE}>
        <title>{t('app.title')}</title>
        <h1 style={{ margin: 0, fontSize: '1.5rem', fontWeight: 700 }}>{t('game.page.somethingWentWrong')}</h1>
        <button type="button" style={_ACTION} onClick={() => window.location.reload()}>{t('app.offlineRetry')}</button>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a href="/" style={_ACTION}>{t('lobby.backToHome')}</a>
        <a href={supportMail(path)} style={{ padding: '.75rem', color: 'inherit' }}>{t('support.report')}</a>
      </body>
    </html>
  );
}
