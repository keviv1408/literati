import en from '@/locales/en.json';
import es from '@/locales/es.json';
import fr from '@/locales/fr.json';
import ja from '@/locales/ja.json';
import ptBR from '@/locales/pt-BR.json';

type Tree = { [key: string]: string | Tree };

function _flat(tree: Tree, path = ''): [string, string][] {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === 'string' ? [[`${path}${key}`, value] as [string, string]] : _flat(value, `${path}${key}.`));
}
const _marks = (text: string) => (text.match(/\{\{\w+\}\}|<\/?\w+>/g) ?? []).sort();
const english = new Map(_flat(en.safety));

it.each([['es', es], ['fr', fr], ['ja', ja], ['pt-BR', ptBR]])('has every safety text in %s', (_language, catalog) => {
  const texts = new Map(_flat(catalog.safety));
  expect([...texts.keys()].sort()).toEqual([...english.keys()].sort());
  for (const [key, text] of texts) expect([key, _marks(text)]).toEqual([key, _marks(english.get(key)!)]);
});

it.each([['en', en], ['es', es], ['fr', fr], ['ja', ja], ['pt-BR', ptBR]])('has no empty safety text or em dash in %s', (_language, catalog) => {
  for (const [key, text] of _flat(catalog.safety)) {
    expect([key, text.trim().length > 0, text.includes('—')]).toEqual([key, true, false]);
  }
});
