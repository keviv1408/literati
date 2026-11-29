import { i18n, LANGUAGE_STORAGE_KEY, restoreLanguage, selectLanguage, t } from '@/lib/i18n';
import en from '@/locales/en.json';
import ja from '@/locales/ja.json';

type Catalog = { [key: string]: string | Catalog };

function _entries(catalog: Catalog, prefix = ''): Record<string, string> {
  return Object.fromEntries(Object.entries(catalog).flatMap(([name, value]) => {
    const key = prefix + name;
    return typeof value === 'string' ? [[key, value]] : Object.entries(_entries(value, key + '.'));
  }));
}

function _tokens(value: string) {
  return (value.match(/{{[^}]+}}|<\/?[\w]+[^>]*>/g) ?? []).sort();
}

it('provides Japanese text for every English key and preserves interpolation and component slots', () => {
  const english = _entries(en);
  const japanese = _entries(ja);
  expect(Object.keys(japanese).sort()).toEqual(Object.keys(english).sort());
  const invalid = Object.entries(english).filter(([key, value]) =>
    !japanese[key].trim() || JSON.stringify(_tokens(japanese[key])) !== JSON.stringify(_tokens(value)),
  ).map(([key]) => key);
  expect(invalid).toEqual([]);
});

afterEach(() => {
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  void i18n.changeLanguage('en');
});

it('opens in English, restores a saved choice, and uses the Japanese plural form', () => {
  restoreLanguage();
  expect(i18n.resolvedLanguage).toBe('en');
  selectLanguage('ja');
  expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ja');
  void i18n.changeLanguage('en');
  restoreLanguage();
  expect(t('shared.cardCount', { count: 1 })).toBe('1枚');
  expect(t('shared.cardCount', { count: 7 })).toBe('7枚');
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'unsupported');
  restoreLanguage();
  expect(t('shared.cardCount', { count: 1 })).toBe('1 card');
});
