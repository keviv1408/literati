'use strict';

const en = require('./wordLists/en.json');
const es = require('./wordLists/es.json');
const fr = require('./wordLists/fr.json');
const ja = require('./wordLists/ja.json');
const pt = require('./wordLists/pt.json');

const WORD_LISTS = [en, ja, fr, es, pt];
const MAX_RESULTS = 2000;

// The app itself gives accounts this name.
const DEFAULT_NAME = /^Player-[0-9a-f]{8}$/;

const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
// Kana and Hindi marks are left out, because a word without them is another word.
const ACCENTS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/gu;
const LOOK_ALIKES = {
  a: 'аαᴀɑ🅐🅰', b: 'вβʙß🅑🅱', c: 'сᴄ¢🅒🅲', d: 'ԁδᴅđðɗ🅓🅳', e: 'еєεᴇəɛ🅔🅴', f: 'ғꜰƒ🅕🅵', g: 'ɢɡ🅖🅶', h: 'һнΗʜħ🅗🅷',
  i: 'іιɪı🅘🅸', j: 'јᴊ🅙🅹', k: 'кκᴋ🅚🅺', l: 'ӏʟł🅛🅻', m: 'мΜᴍ🅜🅼', n: 'пηΝɴŋ🅝🅽', o: 'оοσᴏøө🅞🅾', p: 'рρᴘþ🅟🅿', q: 'ԛ🅠🆀',
  r: 'ʀ🅡🆁', s: 'ѕꜱ🅢🆂', t: 'тτᴛŧ🅣🆃', u: 'υμᴜ🅤🆄', v: 'νѵᴠ🅥🆅', w: 'ωԝᴡ🅦🆆', x: 'хχ🅧🆇', y: 'уүγΥʏ🅨🆈', z: 'ζᴢ🅩🆉',
};
// A copy for textKey, so that a look-alike added above never moves a saved key. Never change it.
const KEY_LOOK_ALIKES = {
  a: '4@аαᴀɑ🅐🅰', ae: 'æ', b: '8вβʙß🅑🅱', c: 'сᴄ¢🅒🅲', d: 'ԁδᴅđðɗ🅓🅳', e: '3еєεᴇəɛ🅔🅴', f: 'ғꜰƒ🅕🅵', g: 'ɢɡ🅖🅶', h: 'һнΗʜħ🅗🅷',
  i: '1l|іιɪıӏʟł🅘🅸🅛🅻', j: 'јᴊ🅙🅹', k: 'кκᴋ🅚🅺', m: 'мΜᴍ🅜🅼', n: 'пηΝɴŋ🅝🅽', o: '0оοσςᴏøө🅞🅾', oe: 'œ', p: 'рρᴘþ🅟🅿', q: 'ԛ🅠🆀',
  r: 'ʀ🅡🆁', s: '5$ѕꜱ🅢🆂', t: '7тτᴛŧ🅣🆃', u: 'υμᴜ🅤🆄', v: 'νѵᴠ🅥🆅', w: 'ωԝᴡ🅦🆆', x: 'хχ🅧🆇', y: 'уүγΥʏ🅨🆈', z: 'ζᴢ🅩🆉',
};
// In a Greek text these count as their capitals, so that a name has one key in both cases. Never change these two either.
const GREEK_SMALL_LETTERS = { h: 'η', m: 'μ', n: 'ν', y: 'υ' };
const LATIN_OR_CYRILLIC = /[\p{Script=Latin}\p{Script=Cyrillic}🅐-🆉]/u;
const PLAIN_LETTERS = _byLookAlike(LOOK_ALIKES);
const KEY_LETTERS = _byLookAlike(KEY_LOOK_ALIKES);
const GREEK_KEY_LETTERS = new Map([...KEY_LETTERS, ..._byLookAlike(GREEK_SMALL_LETTERS)]);

const STRETCHED_KANA = /([ーっッ])\1+/g;
// In many fonts a capital I looks like a small L.
const CAPITAL_I = /(?<=\p{Ll})I+|(?<!I)I+(?=\p{Ll})/gu;
const JAPANESE = '[\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Han}ー]';
const SPACED_JAPANESE = new RegExp(`(?<!\\p{L})${JAPANESE}(?:[^\\p{L}\\p{N}]{1,3}${JAPANESE}(?!\\p{L}))+`, 'gu');

// Bounded, because an open-ended gap is slow on long texts.
const GAP = '{1,9}';
const STAND_INS = { a: '4@*', b: '8', e: '3€*', g: '69', i: '1!|*', l: '1|', o: '0*', s: '5$', t: '7', u: 'v*' };
const WORD_AND_NUMBER = /(?<![a-z\d@$€!|*])([a-z@$€]*)([\d!|*]+)(?![a-z\d@$€!|*])/g;
// Some Greek and Cyrillic letters are read as Latin ones, so the ones beside them are letters too, not gaps.
const LETTER = 'a-z\\u0370-\\u052f';
const SPACED_LETTERS = new RegExp(`(?<![${LETTER}])[a-z](?:[^${LETTER}0-9]{1,3}[a-z](?![${LETTER}])){2,}`, 'g');
const LEET_WORDS = new Set(WORD_LISTS.flatMap((list) => list.leet));
// Hate comes first, so a slur is never taken for a plain insult.
const TERMS = ['hate', 'threats', 'sexual', 'harassment'].map((category) => [
  category, new RegExp(WORD_LISTS.flatMap((list) => list[category]).map(_termPattern).join('|'), 'u'),
]);
const ALLOWED = new RegExp(WORD_LISTS.flatMap((list) => list.allow).map(_allowedPattern).join('|'), 'giu');

const PLATFORM = 'discord|insta(?:gram)?|ig|snap(?:chat)?|telegram|whats ?app|tik ?tok|twitter|facebook|fb|messenger|skype|kik'
  + '|wechat|kakao(?: ?talk)?|line|twitch|youtube|yt|steam|psn|xbox|roblox'
  + '|インスタ(?:グラム)?|ディスコ(?:ード)?|ツイッター|ライン|カカオ(?:トーク)?|スナチャ';
const TOP_DOMAIN = 'com|net|org|info|biz|xyz|app|dev|gg|tv|ly|io|co|jp|kr|cn|tw|uk|fr|br|mx|ar|cl|ru';
const CONTACT = [
  /https?:|www\s?\./,
  new RegExp(`[a-z0-9-]{2}\\s?[.。](?:${TOP_DOMAIN})(?![a-z0-9-])`),
  /[a-z0-9-]\.[a-z]{2,10}\/[^\s/]/,
  /(?<![a-z])(?:dot|punto|ponto|point)[^a-z0-9]{1,3}(?:com|net|org)(?!\s?[a-z])|ドット\s?コム/,
  /[^\s@]@[^\s@.]{1,63}\.[a-z]{2}/,
  /(?<![a-z0-9._%+-])@[a-z_][a-z0-9_.]{2}/,
  /[^\s#]#\d{4}(?!\d)/,
  new RegExp(`(?<![a-z])(?:${PLATFORM})(?![a-z])[^a-z0-9_]{0,3}(?:(?:id|user|name|is|es|est|e)[^a-z0-9_]{1,3}){0,2}`
    + '(?=[a-z.]{0,30}[0-9_])[a-z_][a-z0-9_.]{2}'),
  new RegExp(`(?<![a-z])(?:${PLATFORM}) ?id(?![a-z])\\s?[:=]?\\s?[a-z0-9_.]{3}`),
  /(?<![a-z])(?:discord|insta(?:gram)?|ig|snapchat|telegram|whats ?app|tik ?tok|twitter|skype|wechat|kakao)\s?[:=]\s?[a-z0-9_.]{3}/,
  /(?<![a-z])(?:add me on|my|mi|mon|meu) (?:discord|insta(?:gram)?|snapchat|telegram|whats ?app|tik ?tok|wechat|kakao)(?![a-z])/,
];
const DIGIT_RUN = /(?:\p{Nd}[\s().+‐–−ー-]{0,3}){8,}\p{Nd}/gu;
const COUNTING = '012345678910111213 131211109876543210 1234567890';

const _results = new Map();

function _byLookAlike(groups) {
  return new Map(Object.entries(groups).flatMap(([letters, others]) => [...others].map((other) => [other, letters])));
}

// The keys that textKey saves depend on this too, and on the two patterns it uses.
function _fold(text, letters = PLAIN_LETTERS) {
  return text.normalize('NFKD').replace(INVISIBLE, '').replace(ACCENTS, '').normalize('NFC')
    .replace(/./gsu, (char) => letters.get(char) ?? letters.get(char.toLowerCase()) ?? char)
    .toLowerCase();
}

// A listed term counts as whole words, except at an end with a star, where the word may run on.
function _termPattern(term) {
  const letter = /[a-z]/.test(term) ? LETTER : '\\p{L}';
  const once = letter === LETTER ? '1,2' : '1';
  const body = _fold(term).replace(/^\*|\*$/g, '').replace(/(.)\1*/gu, (run, char) => (
    /\p{L}/u.test(char) ? `[${char}${STAND_INS[char] ?? ''}]{${run.length > 1 ? 2 : once}}` : `[^${letter}]${GAP}`
  ));
  return `${term.startsWith('*') ? '' : `(?<![${letter}])`}${body}${term.endsWith('*') ? '' : `(?![${letter}])`}`;
}

// Allowed words keep their accents, which can be all that sets an ordinary word apart.
function _allowedPattern(words) {
  const body = words.replaceAll(' ', `[^\\p{L}]${GAP}`).replaceAll("'", "['’]");
  return /[a-z]/.test(words) ? `(?<!\\p{L})${body}(?!\\p{L})` : body;
}

// Many players put a number after their name.
function _dropNumber(whole, word, number) {
  return LEET_WORDS.has(word + number.replace(/\D/g, '')) ? whole : `${word} `;
}

// In "you are a b a d" the first letter is a word of its own.
function _joinLetters(spaced) {
  const word = spaced.replace(/[^a-z]/g, '');
  return `${word} ${word.replace(/^[aeiouy]/, '')}`;
}

function _asRead(text) {
  return _fold(text.replace(ALLOWED, ' ')).replace(WORD_AND_NUMBER, _dropNumber).replace(SPACED_LETTERS, _joinLetters)
    .replace(/(.)\1{2,}/gu, '$1$1');
}

function _hasPhoneNumber(text) {
  return (text.match(DIGIT_RUN) ?? []).some((run) => {
    const digits = run.replace(/\P{Nd}/gu, '');
    return new Set(digits).size > 3 && !COUNTING.includes(digits);
  });
}

function _categoryOf(text) {
  if (DEFAULT_NAME.test(text)) return null;
  const visible = text.normalize('NFKC').replace(INVISIBLE, '').replace(STRETCHED_KANA, '$1');
  const withSmallL = visible.replace(CAPITAL_I, (run) => 'l'.repeat(run.length));
  const readings = [...new Set([
    // Names often join their words, as in "QuietOtter".
    ...[visible, withSmallL].flatMap((words) => [words, words.replace(/(?<=\p{Ll})(?=\p{Lu})/gu, ' ')]),
    visible.replace(SPACED_JAPANESE, (spaced) => spaced.replace(/\P{L}/gu, '')),
  ])].map(_asRead);
  const found = TERMS.find(([, terms]) => readings.some((reading) => terms.test(reading)));
  if (found) return found[0];
  const plain = _fold(visible);
  return CONTACT.some((pattern) => pattern.test(plain)) || _hasPhoneNumber(plain) ? 'contact' : null;
}

function checkText(text) {
  if (_results.has(text)) return _results.get(text);
  const category = _categoryOf(text);
  if (_results.size === MAX_RESULTS) _results.delete(_results.keys().next().value);
  _results.set(text, category);
  return category;
}

// Never change what this returns: removed names and lines are stored under it.
function textKey(text) {
  const plain = _fold(text, LATIN_OR_CYRILLIC.test(text.normalize('NFKD')) ? KEY_LETTERS : GREEK_KEY_LETTERS);
  const letters = plain.replace(/[^\p{L}\p{M}\p{N}]/gu, '');
  return (letters || plain.replace(/\s/g, '')).replace(/(.)\1+/gu, '$1') || text;
}

module.exports = { checkText, textKey };
