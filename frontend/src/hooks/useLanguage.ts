'use client';

import { useTranslation } from 'react-i18next';
import { i18n, resolveLanguage, type Language } from '@/lib/i18n';

export function useLanguage(): Language {
  const { i18n: instance } = useTranslation(undefined, { i18n, useSuspense: false });
  return resolveLanguage(instance.resolvedLanguage);
}
