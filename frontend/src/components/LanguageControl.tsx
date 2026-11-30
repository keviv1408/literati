'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { resolveLanguage, selectLanguage, t, type Language } from '@/lib/i18n';

export default function LanguageControl({ value, label, onChange = selectLanguage }: {
  value?: Language; label?: string; onChange?: (language: Language) => void;
} = {}) {
  const language = useLanguage();
  return (
    <label className="flex min-h-11 items-center justify-between gap-3 text-sm">
      {label ?? t('shared.language')}
      <select className="min-h-11 min-w-11 rounded-md border border-sage bg-felt px-3 py-2 text-paper"
        value={value ?? language} onChange={event => onChange(resolveLanguage(event.target.value))}>
        <option lang="en" value="en">{t('shared.english')}</option>
        <option lang="ja" value="ja">{t('shared.japanese')}</option>
        <option lang="fr" value="fr">{t('shared.french')}</option>
        <option lang="es" value="es">{t('shared.spanish')}</option>
        <option lang="pt-BR" value="pt-BR">{t('shared.brazilianPortuguese')}</option>
      </select>
    </label>
  );
}
