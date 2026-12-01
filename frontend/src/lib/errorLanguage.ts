import { i18n, restoreLanguage, type Language } from './i18n';

// The account provider restores the device language when the root error boundary unmounts it.
let lastPageLanguage: Language | undefined;

export function rememberPageLanguage(language: Language) {
  lastPageLanguage = language;
}

export function restoreErrorLanguage() {
  if (lastPageLanguage) {
    void i18n.changeLanguage(lastPageLanguage);
  } else {
    restoreLanguage();
  }
}
