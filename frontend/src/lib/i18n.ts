import { createInstance } from 'i18next';
import en from '@/locales/en.json';
import ja from '@/locales/ja.json';

export type Language = 'en' | 'ja';
export const LANGUAGE_STORAGE_KEY = 'literati_language';

export const i18n = createInstance();

// Bundled resources keep the server and first browser render identical.
void i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  supportedLngs: ['en', 'ja'],
  resources: { en: { translation: en }, ja: { translation: ja } },
  initAsync: false,
  interpolation: { escapeValue: false },
  returnNull: false,
});

export const t = i18n.t.bind(i18n);

export function restoreLanguage() {
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    void i18n.changeLanguage(saved === 'ja' ? 'ja' : 'en');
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
