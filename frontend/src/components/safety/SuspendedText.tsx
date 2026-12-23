import Translate from '@/components/Translate';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';

const _SUPPORT = 'literati.support@gmail.com';

/** Tells a suspended player until when, if there is an end, and whom to write to. */
export default function SuspendedText({ until }: { until: number | null }) {
  const language = useLanguage();
  return (
    <div className="space-y-3 text-sm leading-relaxed text-paper">
      {until !== null && <p>
        {t('safety.suspended.until', { date: new Intl.DateTimeFormat(language, { dateStyle: 'long', timeStyle: 'short' }).format(until) })}
      </p>}
      <p className="[&_a]:underline [&_a]:break-words">
        <Translate i18nKey="safety.suspended.contact" values={{ email: _SUPPORT }} components={{ mail: <a href={`mailto:${_SUPPORT}`} /> }} />
      </p>
    </div>
  );
}
