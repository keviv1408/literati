'use client';

import { usePathname, useRouter } from 'next/navigation';
import BackToHomeButton from '@/components/BackToHomeButton';
import ReportProblem from '@/components/ReportProblem';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';

export default function NotFound() {
  useLanguage();
  const router = useRouter();
  const path = usePathname();
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-felt-glow px-4 text-center text-paper">
      <h1 className="text-2xl font-bold">{t('app.notFound')}</h1>
      <BackToHomeButton variant="felt" onClick={() => router.push('/')} />
      <ReportProblem path={path} />
    </main>
  );
}
