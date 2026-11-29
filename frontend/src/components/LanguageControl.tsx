'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { resolveLanguage, selectLanguage, t } from '@/lib/i18n';

export default function LanguageControl() {
  const language = useLanguage();
  return (
    <label className="flex min-h-11 items-center justify-between gap-3 text-sm">
      {t('shared.language')}
      <select className="rounded-md border border-sage bg-felt px-2 py-1 text-paper"
        value={language} onChange={event => selectLanguage(resolveLanguage(event.target.value))}>
        <option lang="en" value="en">{t('shared.english')}</option>
        <option lang="ja" value="ja">{t('shared.japanese')}</option>
        <option lang="fr" value="fr">{t('shared.french')}</option>
        <option lang="es" value="es">{t('shared.spanish')}</option>
        <option lang="pt-BR" value="pt-BR">{t('shared.brazilianPortuguese')}</option>
      </select>
    </label>
  );
}
