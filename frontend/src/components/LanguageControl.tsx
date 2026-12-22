'use client';

import { useState } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { resolveLanguage, selectLanguage, t, type Language } from '@/lib/i18n';

export default function LanguageControl({ value, label, onChange }: {
  value?: Language; label?: string; onChange?: (language: Language) => void;
} = {}) {
  const language = useLanguage();
  const [loading, setLoading] = useState<Language | null>(null);

  // Without this the menu would jump back to the old language until the new one has loaded.
  async function _select(next: Language) {
    setLoading(next);
    await selectLanguage(next);
    setLoading(current => current === next ? null : current);
  }

  return (
    <label className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span className="wrap-normal">{label ?? t('shared.language')}</span>
      <select className="min-h-11 max-w-full grow rounded-md border border-sage bg-felt px-3 py-2 text-base text-paper"
        value={value ?? loading ?? language} onChange={event => (onChange ?? _select)(resolveLanguage(event.target.value))}>
        <option lang="en" value="en">{t('shared.english')}</option>
        <option lang="ja" value="ja">{t('shared.japanese')}</option>
        <option lang="fr" value="fr">{t('shared.french')}</option>
        <option lang="es" value="es">{t('shared.spanish')}</option>
        <option lang="pt-BR" value="pt-BR">{t('shared.brazilianPortuguese')}</option>
      </select>
    </label>
  );
}
