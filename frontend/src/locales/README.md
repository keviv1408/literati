# English catalog

`en.json` is the source for authored player-facing copy, grouped by feature. English is currently the only supported language and the fallback. Bundled resources initialize synchronously for the web, server rendering, and Android export.

Keep dynamic messages as whole phrases. Preserve interpolation names such as `{{name}}`, named component tags such as `<asker/>`, and plural suffixes such as `_one` and `_other` when editing or preparing another catalog. Player names, room codes, card identifiers, symbols, and protocol values are data.

`Translate` renders styled React slots without tying their position to English word order. Legacy move records retain their original text and styling. The English strings used as wire aliases in `playerError.ts` identify older server responses; change their displayed copy through `errors.legacy` in the catalog.

Development and build scripts generate the offline page and manifest copy from this catalog. Edit `offline.template.html` for offline markup, then run `node scripts/generate-localized-assets.mjs`.

Run `npm run audit:i18n` to check literal translation references, JSX display copy, and public server error codes. Run tests and both builds before publishing catalog or initialization changes.
