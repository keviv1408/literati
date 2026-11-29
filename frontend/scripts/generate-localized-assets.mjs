import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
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
