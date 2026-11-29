'use client';

import type { ComponentProps } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';

export default function Translate(props: ComponentProps<typeof Trans>) {
  const instance = props.i18n ?? i18n;
  const { t } = useTranslation(undefined, { i18n: instance, useSuspense: false });
  return <Trans {...props} i18n={instance} t={t} />;
}
