'use client';

import { useId, useState, type FormEvent } from 'react';
import Translate from '@/components/Translate';
import { useLanguage } from '@/hooks/useLanguage';
import { isAndroidBuild } from '@/lib/appPaths';
import { t } from '@/lib/i18n';
import { siteOrigin } from '@/lib/linkPreview';
import { ageGroupOf, type AgeGroup } from '@/lib/safetyAnswer';

// The app opens its own pages in place of this form, and the website in the phone's browser.
const _rulesUrl = (path: string) => isAndroidBuild() ? new URL(path, siteOrigin).href : path;

/** Asks for the age and shows the rules. The number stays in this form: only its group is handed on. */
export default function AgeRulesForm({ onAnswer, notSaved = false }: {
  onAnswer: (group: AgeGroup) => Promise<unknown>;
  /** An earlier answer could not be saved. */
  notSaved?: boolean;
}) {
  useLanguage();
  const fieldId = useId();
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(notSaved);
  // A Japanese keyboard types full-width digits.
  const typed = text.normalize('NFKC').trim();
  const age = /^\d{1,3}$/.test(typed) ? Number(typed) : 0;
  const valid = age >= 1 && age <= 120;

  async function _agree(event: FormEvent) {
    event.preventDefault();
    if (!valid || saving) return;
    setFailed(false);
    setSaving(true);
    try {
      await onAnswer(ageGroupOf(age));
    } catch {
      setFailed(true);
    }
    setSaving(false);
  }

  return (
    <form onSubmit={_agree} className="space-y-4">
      <div>
        <label htmlFor={fieldId} className="mb-1.5 block font-semibold">{t('safety.rules.age')}</label>
        <input id={fieldId} type="text" inputMode="numeric" autoComplete="off" maxLength={3} value={text}
          disabled={saving} onChange={event => setText(event.target.value)}
          className="min-h-11 w-24 rounded-xl border border-sage bg-felt-inset px-3 py-2 text-base text-paper focus:outline-none focus:ring-2 focus:ring-sage" />
      </div>
      <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-paper">
        <li>{t('safety.rules.kind')}</li>
        <li>{t('safety.rules.private')}</li>
        <li>{t('safety.rules.control')}</li>
        <li>{t('safety.rules.consequence')}</li>
      </ul>
      <p className="text-sm text-paper-muted [&_a]:inline-block [&_a]:py-2 [&_a]:text-paper [&_a]:underline">
        <Translate i18nKey="safety.rules.links" components={{
          terms: <a href={_rulesUrl('/terms.html')} target="_blank" rel="noreferrer" hrefLang="en" />,
          community: <a href={_rulesUrl('/terms.html#community-rules')} target="_blank" rel="noreferrer" hrefLang="en" />,
          privacy: <a href={_rulesUrl('/privacy.html')} target="_blank" rel="noreferrer" hrefLang="en" />,
        }} />
      </p>
      {failed && <p role="alert" className="text-sm text-red-400">{t('safety.rules.saveFailed')}</p>}
      <button type="submit" disabled={!valid || saving}
        className="min-h-11 w-full rounded-xl bg-copper px-4 py-2 font-semibold text-felt enabled:hover:bg-copper-hover disabled:cursor-not-allowed disabled:opacity-60">
        {t('safety.rules.agree')}
      </button>
    </form>
  );
}
