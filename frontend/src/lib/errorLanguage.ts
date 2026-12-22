import { restoreLanguage, showLanguage, type Language } from './i18n';

// The account provider restores the device language when the root error boundary unmounts it.
let lastPageLanguage: Language | undefined;

export function rememberPageLanguage(language: Language) {
  lastPageLanguage = language;
}

export function restoreErrorLanguage() {
  if (lastPageLanguage) {
    void showLanguage(lastPageLanguage);
  } else {
    void restoreLanguage();
  }
}
