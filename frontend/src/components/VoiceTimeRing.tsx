'use client';

import { useEffect, useRef, useState } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { useVoiceBalance } from '@/hooks/useVoiceBalance';
import { t } from '@/lib/i18n';
import { formatVoiceTime, voiceBalanceColor } from '@/lib/voiceAllowance';

interface Props {
  token: string;
  connected: boolean;
  descriptionId: string;
}

export default function VoiceTimeRing({ token, connected, descriptionId }: Props) {
  const language = useLanguage();
  const { balance } = useVoiceBalance(token);
  const [remaining, setRemaining] = useState<number | null>(null);
  const anchor = useRef<{ seconds: number; at: number; connected: boolean; month: string } | null>(null);

  useEffect(() => {
    if (!balance) {
      anchor.current = null;
      return;
    }
    const now = performance.now();
    const month = new Date().toISOString().slice(0, 7);
    const previous = anchor.current;
    let seconds = balance.remainingSeconds;
    if (previous && previous.month === month && (previous.connected || connected)) {
      const elapsed = previous.connected ? (now - previous.at) / 1000 : 0;
      // A delayed provider report can include seconds the ring already counted.
      seconds = Math.min(seconds, Math.max(0, previous.seconds - elapsed));
    }
    anchor.current = { seconds, at: now, connected, month };
    function update() {
      const elapsed = connected ? (performance.now() - now) / 1000 : 0;
      setRemaining(Math.max(0, Math.ceil(seconds - elapsed)));
    }
    update();
    if (!connected) return;
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [balance, connected]);

  if (!balance || remaining === null || balance.totalSeconds <= 0) return null;
  const fraction = Math.min(1, remaining / balance.totalSeconds);
  const description = t('account.voiceBalance', {
    remaining: formatVoiceTime(remaining, language),
    total: formatVoiceTime(balance.totalSeconds, language),
  });

  return <>
    <svg className={`voice-time-ring ${voiceBalanceColor(fraction)}`} viewBox="0 0 44 44"
      role="meter" aria-label={t('account.monthlyVoiceBalance')} aria-valuenow={remaining}
      aria-valuemin={0} aria-valuemax={balance.totalSeconds} aria-valuetext={description}>
      <circle cx="22" cy="22" r="18.5" fill="none" stroke={remaining ? '#52636d' : 'currentColor'}
        strokeWidth="2.5" opacity={remaining ? 0.65 : 0.45} />
      {remaining > 0 && <circle cx="22" cy="22" r="18.5" fill="none" stroke="currentColor"
        strokeWidth="2.5" pathLength="100" strokeDasharray="100" strokeDashoffset={100 * (1 - fraction)}
        transform="rotate(-90 22 22)" />}
    </svg>
    <span id={descriptionId} className="sr-only">{description}</span>
  </>;
}
