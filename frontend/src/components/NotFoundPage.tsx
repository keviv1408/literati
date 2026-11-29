'use client';

import NextError from 'next/error';
import { t } from '@/lib/i18n';

export default function NotFound() {
  return <NextError statusCode={404} title={t('app.notFound')} />;
}
