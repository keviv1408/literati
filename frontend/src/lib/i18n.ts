import { createInstance } from 'i18next';
import en from '@/locales/en.json';
import ja from '@/locales/ja.json';
import fr from '@/locales/fr.json';
import es from '@/locales/es.json';
import ptBR from '@/locales/pt-BR.json';

export const LANGUAGES = ['en', 'ja', 'fr', 'es', 'pt-BR'] as const;
export type Language = typeof LANGUAGES[number];
export const LANGUAGE_STORAGE_KEY = 'literati_language';

export const i18n = createInstance();

// Bundled resources keep the server and first browser render identical.
void i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  supportedLngs: [...LANGUAGES],
  resources: {
    en: { translation: en }, ja: { translation: ja }, fr: { translation: fr },
    es: { translation: es }, 'pt-BR': { translation: ptBR },
  },
  initAsync: false,
  interpolation: { escapeValue: false },
  returnNull: false,
});

export const t = i18n.t.bind(i18n);

export function resolveLanguage(language: string | null | undefined): Language {
  return LANGUAGES.find(value => value === language) ?? 'en';
}

export function restoreLanguage() {
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    void i18n.changeLanguage(resolveLanguage(saved));
  } catch {
    // The active language still works when device storage is unavailable.
  }
}

export function selectLanguage(language: Language) {
  void i18n.changeLanguage(language);
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Private browsing can disable persistence.
  }
}
