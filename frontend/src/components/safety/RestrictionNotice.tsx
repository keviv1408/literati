import Translate from '@/components/Translate';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import type { Restriction } from '@/lib/safetyApi';

const _SUPPORT = 'literati.support@gmail.com';
const _TITLES = {
  voice: 'safety.notice.voice',
  lines: 'safety.notice.lines',
  suspended: 'safety.suspended.title',
} as const;

/** Says what is off, until when, and how to appeal. It says nothing about the cause. */
export default function RestrictionNotice({ kind, until, titleId }: Restriction & { titleId?: string }) {
  const language = useLanguage();
  return (
    // The end can arrive after the rest.
    <div aria-live="polite" className="space-y-3 text-sm leading-relaxed text-paper">
      <h2 id={titleId} className="text-xl font-bold leading-snug">{t(_TITLES[kind])}</h2>
      {until !== undefined && <p>
        {until === null ? t('safety.notice.noEnd')
          : t('safety.notice.until', { date: new Intl.DateTimeFormat(language, { dateStyle: 'long', timeStyle: 'short' }).format(until) })}
      </p>}
      <p className="[&_a]:underline [&_a]:break-words">
        <Translate i18nKey="safety.notice.appeal" values={{ email: _SUPPORT }} components={{ mail: <a href={`mailto:${_SUPPORT}`} /> }} />
      </p>
    </div>
  );
}
