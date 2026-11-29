import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const { app } = JSON.parse(await readFile(new URL('src/locales/en.json', root), 'utf8'));
const { app: japanese } = JSON.parse(await readFile(new URL('src/locales/ja.json', root), 'utf8'));
const template = await readFile(new URL('src/locales/offline.template.html', root), 'utf8');
const html = template.replace(/\{\{(ja\.)?(\w+)\}\}/g, (_, locale, key) => _escape((locale ? japanese : app)[key]));
await writeFile(new URL('public/offline.html', root), html);

const manifestPath = new URL('public/manifest.json', root);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
for (const [language, copy] of [['en', app], ['ja', japanese]]) {
  manifest.lang = language;
  manifest.name = copy.manifestName;
  manifest.description = copy.manifestDescription;
  Object.assign(manifest.shortcuts[0], {
    name: copy.playNow,
    short_name: copy.play,
    description: copy.shortcutDescription,
  });
  const target = language === 'en' ? manifestPath : new URL('public/manifest.ja.json', root);
  await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`);
}

function _escape(value) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}
