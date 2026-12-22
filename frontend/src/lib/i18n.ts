import { createInstance } from 'i18next';
import en from '@/locales/en.json';

export const LANGUAGES = ['en', 'ja', 'fr', 'es', 'pt-BR'] as const;
export type Language = typeof LANGUAGES[number];
export const LANGUAGE_STORAGE_KEY = 'literati_language';

const _catalogs = {
  ja: () => import('@/locales/ja.json'),
  fr: () => import('@/locales/fr.json'),
  es: () => import('@/locales/es.json'),
  'pt-BR': () => import('@/locales/pt-BR.json'),
};

export const i18n = createInstance();

// Bundled English keeps the server and first browser render identical.
void i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  supportedLngs: [...LANGUAGES],
  resources: { en: { translation: en } },
  initAsync: false,
  interpolation: { escapeValue: false },
  returnNull: false,
});

export const t = i18n.t.bind(i18n);

export function resolveLanguage(language: string | null | undefined): Language {
  return LANGUAGES.find(value => value === language) ?? 'en';
}

let _wanted: Language = 'en';

function _loadCatalog(language: Language) {
  if (language === 'en' || i18n.hasResourceBundle(language, 'translation')) return null;
  return _catalogs[language]().then(catalog => {
    i18n.addResourceBundle(language, 'translation', catalog.default);
  });
}

/** Switches once the catalog is there. A catalog that cannot load leaves the current language on screen. */
export async function showLanguage(language: Language): Promise<void> {
  _wanted = language;
  const loading = _loadCatalog(language);
  try {
    if (loading) await loading;
  } catch {
    return;
  }
  // A later choice can finish loading first.
  if (_wanted === language) void i18n.changeLanguage(language);
}

function _savedLanguage(): Language | null {
  try {
    return resolveLanguage(window.localStorage.getItem(LANGUAGE_STORAGE_KEY));
  } catch {
    // The active language still works when device storage is unavailable.
    return null;
  }
}

export async function restoreLanguage(): Promise<void> {
  const saved = _savedLanguage();
  if (saved) await showLanguage(saved);
}

export function selectLanguage(language: Language): Promise<void> {
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Private browsing can disable persistence.
  }
  return showLanguage(language);
}

// The page stays hidden until this arrives, so it starts before React does.
if (typeof window !== 'undefined') _loadCatalog(_savedLanguage() ?? 'en')?.catch(() => {});
