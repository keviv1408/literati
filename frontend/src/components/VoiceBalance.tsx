'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { useVoiceBalance } from '@/hooks/useVoiceBalance';
import { formatVoiceTime, voiceBalanceColor } from '@/lib/voiceAllowance';
import { t } from '@/lib/i18n';

export default function VoiceBalance({ token }: { token: string }) {
  const language = useLanguage();
  const { balance, failed } = useVoiceBalance(token);

  const label = t('account.monthlyVoiceBalance');
  let content;
  if (failed || !balance) {
    content = <p className="text-sm text-paper-muted">{t(failed ? 'account.voiceBalanceUnavailable' : 'shared.loading')}</p>;
  } else {
    const { remainingSeconds, totalSeconds } = balance;
    const fraction = remainingSeconds / totalSeconds;
    const color = voiceBalanceColor(fraction);
    const remaining = formatVoiceTime(remainingSeconds, language);
    const description = t('account.voiceBalance', { remaining, total: formatVoiceTime(totalSeconds, language) });

    content = (
      <div className={`mt-1 flex items-center gap-3 ${color}`} title={description}>
        <div
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={totalSeconds}
          aria-valuenow={remainingSeconds}
          aria-valuetext={description}
          className="h-2.5 flex-1 overflow-hidden rounded-full bg-felt-inset ring-1 ring-inset ring-sage/50 forced-colors:border"
        >
          <div className="h-full rounded-full bg-current forced-colors:bg-[Highlight] forced-colors:forced-color-adjust-none"
            style={{ width: `${fraction * 100}%` }} />
        </div>
        <span aria-hidden="true" className="text-sm font-semibold tabular-nums">{remaining}</span>
      </div>
    );
  }

  return (
    <section className="mb-6 border-b border-sage/40 pb-4">
      <h2 className="font-semibold">{label}</h2>
      {content}
    </section>
  );
}
