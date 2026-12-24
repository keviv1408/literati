'use client';

import Link from 'next/link';
import SafetyPeople from '@/components/safety/SafetyPeople';
import { useAccount } from '@/contexts/AccountContext';
import { useHydrated } from '@/hooks/useHydrated';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';

export default function SafetyPage() {
  useLanguage();
  const { session, loading } = useAccount();
  const hydrated = useHydrated();
  return (
    <main className="min-h-dvh bg-felt-glow px-4 py-6 text-paper">
      <div className="mx-auto max-w-lg">
        <Link className="mb-4 inline-flex min-h-11 items-center gap-2 text-sm text-gold hover:underline" href="/">
          <span aria-hidden="true">←</span>{t('stats.backHome')}
        </Link>
        <div className="rounded-2xl border border-sage/40 bg-felt-panel p-5 sm:p-8">
          <h1 className="mb-6 font-serif text-3xl">{t('safety.page.title')}</h1>
          {loading || !hydrated ? <p role="status">{t('shared.loading')}</p> : <SafetyPeople key={session?.user.id ?? 'guest'} />}
          <a className="inline-flex min-h-11 items-center text-gold underline underline-offset-4" href="/terms.html#community-rules" hrefLang="en">
            {t('safety.page.rules')}
          </a>
        </div>
      </div>
    </main>
  );
}
