'use client';

import { restoreErrorLanguage } from '@/lib/errorLanguage';
import { t } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';
import NextError from 'next/error';
import { useEffect, useLayoutEffect } from 'react';
import { trackException } from '@/lib/analytics';
import { claimChunkReload } from '@/lib/chunkReload';

export default function GlobalError({ error }: Readonly<{ error: Error & { digest?: string } }>) {
  const language = useLanguage();
  useLayoutEffect(restoreErrorLanguage, []);
  // The root boundary swallows render errors, so exception autocapture never sees them.
  useEffect(() => {
    trackException(error);
    if (claimChunkReload(error)) window.location.reload();
  }, [error]);

  return (
    <html lang={language}>
      <body>
        <NextError statusCode={0} title={t('app.applicationError')} />
      </body>
    </html>
  );
}
