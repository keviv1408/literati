'use client';

import { t } from '@/lib/i18n';
import NextError from 'next/error';
import { useEffect } from 'react';
import { trackException } from '@/lib/analytics';
import { claimChunkReload } from '@/lib/chunkReload';

export default function GlobalError({ error }: Readonly<{ error: Error & { digest?: string } }>) {
  // The root boundary swallows render errors, so exception autocapture never sees them.
  useEffect(() => {
    trackException(error);
    if (claimChunkReload(error)) window.location.reload();
  }, [error]);

  return (
    <html lang="en">
      <body>
        <NextError statusCode={0} title={t('app.applicationError')} />
      </body>
    </html>
  );
}
