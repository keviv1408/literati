import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const { app } = JSON.parse(await readFile(new URL('src/locales/en.json', root), 'utf8'));
const template = await readFile(new URL('src/locales/offline.template.html', root), 'utf8');
const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => _escape(app[key]));
await writeFile(new URL('public/offline.html', root), html);

const manifestPath = new URL('public/manifest.json', root);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.name = app.manifestName;
manifest.description = app.manifestDescription;
Object.assign(manifest.shortcuts[0], {
  name: app.playNow,
  short_name: app.play,
  description: app.shortcutDescription,
});
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

function _escape(value) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}
