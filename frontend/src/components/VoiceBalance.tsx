'use client';

import { useEffect, useState } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { getVoiceBalance, type VoiceAllowance } from '@/lib/api';
import { t } from '@/lib/i18n';

function _formatTime(seconds: number, language: string) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  const unit = (number: number, name: 'minute' | 'second') =>
    new Intl.NumberFormat(language, { style: 'unit', unit: name, unitDisplay: 'short' }).format(number);
  return [minutes || !remainder ? unit(minutes, 'minute') : '', remainder ? unit(remainder, 'second') : '']
    .filter(Boolean).join(' ');
}

export default function VoiceBalance({ token }: { token: string }) {
  const language = useLanguage();
  const [balance, setBalance] = useState<VoiceAllowance | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await getVoiceBalance(token, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
        if (!controller.signal.aborted) {
          setBalance(result);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        pending = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 15000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [token]);

  return <section className="mb-6 border-b border-sage/40 pb-4">
    <h2 className="font-semibold">{t('account.voiceChat')}</h2>
    <p className="text-sm text-paper-muted">{failed ? t('account.voiceBalanceUnavailable') : balance
      ? t('account.voiceBalance', {
        remaining: _formatTime(balance.remainingSeconds, language),
        total: _formatTime(balance.totalSeconds, language),
      }) : t('shared.loading')}</p>
  </section>;
}
