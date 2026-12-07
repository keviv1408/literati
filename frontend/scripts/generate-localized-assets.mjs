import { readdir, readFile, writeFile } from 'node:fs/promises';
import { sep } from 'node:path';

const root = new URL('../', import.meta.url);
const variants = {};
const audioFiles = await readdir(new URL('public/sounds/table/en/', root), { recursive: true });
for (const file of audioFiles.sort()) {
  const match = /^(\w+)\/ask-([1-3])\/((?:[1-9]|1[0-3])_[shdc])\.mp3$/.exec(file.split(sep).join('/'));
  if (!match) continue;
  const [, voice, variant, card] = match;
  (variants[`${voice}/${card}`] ??= []).push(Number(variant));
}
await writeFile(new URL('src/lib/en-ask-recordings.json', root), JSON.stringify(variants, null, 2) + '\n');

const languages = ['en', 'ja', 'fr', 'es', 'pt-BR'];
const catalogs = Object.fromEntries(await Promise.all(languages.map(async language => {
  const { app } = JSON.parse(await readFile(new URL(`src/locales/${language}.json`, root), 'utf8'));
  return [language, app];
})));
const app = catalogs.en;
const template = await readFile(new URL('src/locales/offline.template.html', root), 'utf8');
const offlineKeys = ['offlineTitle', 'offlineHeading', 'offlineBody', 'offlineRetry'];
const offline = Object.fromEntries(languages.map(language => [language,
  Object.fromEntries(offlineKeys.map(key => [key, catalogs[language][key] ?? app[key]])),
]));
const html = template.replace('{{offlineTranslations}}', JSON.stringify(offline).replace(/</g, '\\u003c'))
  .replace(/\{\{(\w+)\}\}/g, (_, key) => _escape(app[key]));
await writeFile(new URL('public/offline.html', root), html);

const manifestPath = new URL('public/manifest.json', root);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
for (const [language, copy] of Object.entries(catalogs)) {
  manifest.lang = language;
  manifest.name = copy.manifestName;
  manifest.description = copy.manifestDescription;
  Object.assign(manifest.shortcuts[0], {
    name: copy.playNow,
    short_name: copy.play,
    description: copy.shortcutDescription,
  });
  const target = language === 'en' ? manifestPath : new URL(`public/manifest.${language}.json`, root);
  await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`);
}

function _escape(value) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}
