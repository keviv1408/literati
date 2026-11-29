import { createInstance } from 'i18next';
import en from '@/locales/en.json';

export const i18n = createInstance();

// Bundled resources keep the server and first browser render identical.
void i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  supportedLngs: ['en'],
  resources: { en: { translation: en } },
  initAsync: false,
  interpolation: { escapeValue: false },
  returnNull: false,
});

export const t = i18n.t.bind(i18n);
