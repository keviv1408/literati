import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const _directory = path.dirname(fileURLToPath(import.meta.url));
const en = JSON.parse(fs.readFileSync(path.join(_directory, '../src/locales/en.json'), 'utf8'));

const issues = [];
let references = 0;
function _hasKey(key) {
  const parts = key.split('.');
  let value = en;
  for (const part of parts.slice(0, -1)) value = value?.[part];
  const leaf = parts.at(-1);
  return value && (typeof value[leaf] === 'string' || Object.keys(value).some(entry => entry.startsWith(`${leaf}_`)));
}
function _walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') _walk(filename);
      continue;
    }
    if (!/\.tsx?$/.test(filename)) continue;
    const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true,
      filename.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const _issue = (node, message) => issues.push(`${filename}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${message}`);
    function _checkKey(node) {
      if (!node || !ts.isStringLiteral(node)) return;
      references++;
      if (!_hasKey(node.text)) _issue(node, `Missing catalog key: ${node.text}`);
    }
    function _visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') _checkKey(node.arguments[0]);
      if (ts.isJsxAttribute(node) && node.name.getText(source) === 'i18nKey') _checkKey(node.initializer);
      if (ts.isJsxText(node) && /[A-Za-z]{2}/.test(node.text)) _issue(node, `Unlocalized JSX text: ${node.text.trim()}`);
      if (ts.isJsxAttribute(node) && /^(aria-label|aria-description|title|placeholder|alt)$/.test(node.name.getText(source)) &&
          node.initializer && ts.isStringLiteral(node.initializer) && /[A-Za-z]{2}/.test(node.initializer.text)) {
        _issue(node, `Unlocalized display attribute: ${node.initializer.text}`);
      }
      ts.forEachChild(node, _visit);
    }
    _visit(source);
  }
}
_walk(path.join(_directory, '../src'));
function _checkPublicCodes(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') _checkPublicCodes(filename);
    } else if (filename.endsWith('.js')) {
      const source = fs.readFileSync(filename, 'utf8');
      for (const match of source.matchAll(/(?:errorCode|code):\s*'([A-Z_]+)'/g)) {
        if (!Object.hasOwn(en.errors.codes, match[1])) issues.push(`${filename}: missing public error code ${match[1]}`);
      }
    }
  }
}
_checkPublicCodes(path.join(_directory, '../../backend/src'));
if (issues.length) {
  console.error(issues.join('\n'));
  process.exitCode = 1;
} else console.log(`Checked ${references} literal catalog references; no unlocalized JSX copy or display attributes.`);
