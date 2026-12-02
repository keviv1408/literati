'use client';

import Link from 'next/link';
import VoiceBalance from '@/components/VoiceBalance';
import AccountControls from '@/components/AccountControls';
import AccountPreferences from '@/components/AccountPreferences';
import { useAccount } from '@/contexts/AccountContext';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';

export default function PlayerSettingsPage() {
  useLanguage();
  const { session, loading } = useAccount();
  return (
    <main className="min-h-dvh bg-felt-glow px-4 py-6 text-paper">
      <div className="mx-auto max-w-lg">
        <Link className="mb-4 inline-flex min-h-11 items-center gap-2 text-sm text-gold hover:underline" href="/">
          <span aria-hidden="true">←</span>{t('stats.backHome')}
        </Link>
        <section className="rounded-xl border border-sage/40 bg-felt-panel p-5 sm:p-8">
          <h1 className="mb-6 font-serif text-3xl">{t('account.playerProfile')}</h1>
          {loading ? <p role="status">{t('shared.loading')}</p>
            : session ? <div key={session.user.id}>
                <VoiceBalance token={session.access_token} />
                <AccountPreferences />
              </div>
              : <>
                  <p className="mb-3 text-paper-muted">{t('account.signInForSettings')}</p>
                  <AccountControls showLegalNote />
                </>}
        </section>
      </div>
    </main>
  );
}
