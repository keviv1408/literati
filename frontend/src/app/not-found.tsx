import type { Metadata } from 'next';
import { t } from '@/lib/i18n';

export { default } from '@/components/NotFoundPage';

export const metadata: Metadata = { title: t('app.notFoundTitle') };
