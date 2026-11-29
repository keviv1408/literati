'use client';

import NextError from 'next/error';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';

export default function NotFound() {
  useLanguage();
  return <NextError statusCode={404} title={t('app.notFound')} />;
}
