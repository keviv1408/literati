import { createInstance } from 'i18next';
import en from '@/locales/en.json';
import fr from '@/locales/fr.json';
import es from '@/locales/es.json';
import ptBR from '@/locales/pt-BR.json';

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

function _parents(value: string) {
  const stack: string[] = [];
  const parents: string[] = [];
  for (const match of value.matchAll(/<(\/?)(\w+)(\/?)>/g)) {
    const [, closing, name, selfClosing] = match;
    if (closing) {
      expect(stack.pop()).toBe(name);
    } else {
      parents.push(`${stack.at(-1) ?? ''}/${name}`);
      if (!selfClosing) stack.push(name);
    }
  }
  expect(stack).toEqual([]);
  return parents.sort();
}

const english = _entries(en);

describe.each([['fr', fr], ['es', es], ['pt-BR', ptBR]] as const)('%s catalog', (language, catalog) => {
  const translated = _entries(catalog);

  it('covers every English entry and preserves variables and nested rich slots', () => {
    expect(Object.keys(english).filter(key => !(key in translated))).toEqual([]);
    for (const [key, value] of Object.entries(translated)) {
      const family = key.replace(/_(many|zero)$/, '');
      const reference = english[key] ?? english[family + '_other'];
      expect(reference).toBeDefined();
      expect(value.trim()).not.toBe('');
      expect(_tokens(value)).toEqual(_tokens(reference));
      expect(_parents(value)).toEqual(_parents(reference));
    }
  });

  it('resolves translations without fallback and selects the locale plural forms', () => {
    const instance = createInstance();
    void instance.init({
      lng: language, fallbackLng: false, initAsync: false,
      resources: { [language]: { translation: catalog } },
      interpolation: { escapeValue: false },
    });
    for (const [key, value] of Object.entries(translated)) {
      const variables = Object.fromEntries([...value.matchAll(/{{([^}]+)}}/g)].map(match => [match[1], 'Example']));
      const result = instance.t(key, { ...variables, count: 2, returnDetails: true });
      expect(result.usedLng).toBe(language);
      expect(result.res).not.toBe(key);
      expect(result.res).not.toContain('{{');
    }
    for (const key of Object.keys(english).filter(key => key.endsWith('_one'))) {
      const family = key.slice(0, -4);
      for (const count of [0, 1, 2, 1.5, 1_000_000]) {
        const category = count === 0 && translated[family + '_zero'] ? 'zero' : new Intl.PluralRules(language).select(count);
        expect(instance.t(family, { count, returnDetails: true }).exactUsedKey).toBe(`${family}_${category}`);
      }
    }
  });
});
