'use strict';

const { randomBytes } = require('crypto');
const { readdirSync, readFileSync } = require('fs');
const path = require('path');
const { fillWithBots } = require('../game/botFiller');
const { checkText, textKey } = require('../safety/textRules');

const LOCALES = path.join(__dirname, '../../../frontend/src/locales');
const LANGUAGES = ['en', 'ja', 'fr', 'es', 'pt-BR'];

function readLocale(file) {
  return JSON.parse(readFileSync(path.join(LOCALES, file), 'utf8'));
}

function strings(value) {
  return typeof value === 'string' ? [value] : Object.values(value).flatMap(strings);
}

function refused(texts) {
  return texts.filter((text) => checkText(text) !== null);
}

describe('checkText refuses', () => {
  it.each([
    ['en', 'harassment', 'You asshole'],
    ['en', 'hate', 'White power!'],
    ['en', 'threats', 'Go kill yourself'],
    ['en', 'sexual', 'Suck my dick'],
    ['ja', 'harassment', 'このクソ野郎'],
    ['ja', 'hate', 'チョン公は帰れ'],
    ['ja', 'threats', 'お前もう死ねよ'],
    ['ja', 'sexual', 'セックスしよう'],
    ['fr', 'harassment', "Espèce d'enculé"],
    ['fr', 'hate', 'Sale pédé !'],
    ['fr', 'threats', 'Je vais te tuer'],
    ['fr', 'sexual', 'Suce ma bite'],
    ['es', 'harassment', 'Hijo de puta'],
    ['es', 'hate', '¡Maricón!'],
    ['es', 'threats', 'Te voy a matar'],
    ['es', 'sexual', 'Chúpame la polla'],
    ['pt', 'harassment', 'Vai tomar no cu'],
    ['pt', 'hate', 'Seu viado'],
    ['pt', 'threats', 'Vou te matar'],
    ['pt', 'sexual', 'Chupa meu pau'],
  ])('%s %s: %s', (_language, category, text) => {
    expect(checkText(text)).toBe(category);
  });

  it.each([
    ['harassment', 'You are a b i t c h'],
    ['harassment', 'Merd3'],
    ['sexual', 'BigDick99'],
    ['hate', 'White power, asshole'],
    ['threats', "I'll beat you up next time"],
  ])('%s: %s', (category, text) => {
    expect(checkText(text)).toBe(category);
  });

  it.each([
    ['threats', 'KiII yourseIf'],
    ['harassment', 'SaIope'],
    ['harassment', 'giIipoIIas'],
    ['hate', 'HitIer'],
    ['harassment', 'BigSIut'],
  ])('a capital I in place of a small L, %s: %s', (category, text) => {
    expect(checkText(text)).toBe(category);
  });

  it.each([
    ['threats', 'しねーー'],
    ['sexual', 'おっっぱい'],
    ['sexual', 'セッッックス'],
    ['sexual', 'ち ん こ'],
    ['threats', '殺 す'],
    ['threats', 'お前 は し ね'],
  ])('stretched or spaced Japanese, %s: %s', (category, text) => {
    expect(checkText(text)).toBe(category);
  });

  const DISGUISES = {
    'as it is': (word) => word,
    'with zero-width characters inside': (word) => [...word].join('\u200b'),
    'in full-width letters': (word) => word.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)),
    'with Cyrillic look-alikes': (word) => word.replace(/[aehjops]/g, (c) => 'аеһјорѕ'['aehjops'.indexOf(c)]),
    'with digits for letters': (word) => word.replace(/[aeos]/g, (c) => '4305'['aeos'.indexOf(c)]),
    'with spaced letters': (word) => [...word].join(' '),
    'with tripled letters': (word) => word.replace(/[a-z]/g, '$&$&$&'),
    'with accents added': (word) => word.replace(/[a-z]/g, '$&\u0301').normalize('NFC'),
  };
  it.each(['asshole', 'pendejo'].flatMap((word) => Object.keys(DISGUISES).map((name) => [word, name])))('%s %s', (word, name) => {
    const text = DISGUISES[name](word);
    for (const line of [text, text.toUpperCase(), `${text}!`, `Oh ${text}, no`]) expect([line, checkText(line)]).toEqual([line, 'harassment']);
  });

  it.each([
    'me@example.com', 'example .com', 'www.example.jp', '+81 90 1234 5678', 'discord: kato#1234', 'insta kato_99', '@kato_99',
    'https://example.com/room', 't.me/kato', '090-1234-5678', '06 12 34 56 78', '０９０ー１２３４ー５６７８',
    'my insta is kato99', 'Add me on Discord!', 'LINE ID: katokun', 'インスタ kato_99', 'kato at example dot com',
  ])('contact details: %s', (text) => {
    expect(checkText(text)).toBe('contact');
  });
});

describe('checkText accepts', () => {
  it.each([
    'Dickson', 'Cassandra', 'Scunthorpe', 'Hancock', 'Cockburn', 'Dikshit', 'Phuc', 'Takeshita', 'Yamashita', 'Shitara',
    'Fukuda', 'Fukushima', 'Assunta', 'Constance', 'Titus', "O'Brien", 'José', 'François', 'João', 'さくら', '민수', 'محمد',
    'नमस्ते', '加油',
    'Niger', 'Essex', 'Naz', 'Jaap', 'Bich', 'Fuku', 'Conno', 'PhucKhang', 'SandipShitole', 'ナガイジュン', 'S.Dev',
    'Репейник', 'Anna123', 'Queen94', 'Leo123456789', 'Garcés', 'Garces', 'Ian', 'Illia',
  ])('the name %s', (name) => {
    expect(checkText(name)).toBeNull();
  });

  it.each([
    'Nice try!', 'Shoot, no!', 'Kill the lights', '7 of hearts', 'I have 4 aces', '10/10', 'Not today!', "C'est raté !",
    '¡Qué va!', 'Que pena!', '残念でした',
    'Push it!', 'As soon as I can', 'You kill me!', "You're gonna die laughing", "Don't @ me", 'Oh snap: you lost', "That's my line!",
    'P A S S', 'I took the jack off you', 'Goodie!', 'Stop sniggering', "I'm rapping", 'Cock-a-doodle-doo!',
    'Désolé du retard !', "C'est râpé !", 'Je rappe', 'Les p’tits malins', 'Pas si vite', 'Pas de pique-nique', 'On joue au chibre',
    'Un cono, por favor', '¡Te vas a morir de risa!', 'Con todo', 'Toma. Es tuya', 'Sale con un as',
    'Pede outra!', 'Boa. Com certeza!', 'Mais um ponto com essa!', 'Dama de paus', 'kkkkk',
    'わたしね', 'シネマ', 'ところすごい', 'ガチンコ勝負', 'パチンコ', 'いい彼氏ね', 'ナイスプレイ!プロ!', 'まだ死ねない', 'ジョコビッチ',
    'ききちがい', 'キッチンコーナー', '手札を晒すぞ', '生きる価値がある', 'С этим не поспоришь',
    'I win 1000000000 points', '10 9 8 7 6 5 4 3 2 1', '2026-12-23',
    'Good hand! Job done.', 'Beat you! Up next?', 'Beat you! Up for another?', 'Beat u! Up next?', 'Good hand, job done', 'Good hand! Job well done.',
    'パ チ ン コ', 'ガッッチンコ!', 'が ん ば れ !', 'シ ネ マ',
  ])('the line %s', (line) => {
    expect(checkText(line)).toBeNull();
  });

  it('the default account names', () => {
    const names = ['12345678', '90817263', '00000000', 'deadbeef']
      .concat(Array.from({ length: 5000 }, () => randomBytes(4).toString('hex')))
      .map((hex) => `Player-${hex}`);
    expect(refused(names)).toEqual([]);
  });

  it('the bot names', () => {
    const names = fillWithBots(8, new Map()).map((seat) => seat.displayName);
    expect(names).toHaveLength(8);
    expect(refused(names)).toEqual([]);
  });

  it('every line the app says itself', () => {
    const lines = LANGUAGES.flatMap((language) => strings(readLocale(`${language}.json`).asks.reactions))
      .concat(readdirSync(LOCALES).filter((file) => file.endsWith('.json') && !LANGUAGES.includes(path.basename(file, '.json')))
        .flatMap((file) => strings(readLocale(file))));
    expect(lines.length).toBeGreaterThan(1000);
    expect(refused(lines)).toEqual([]);
  });
});

describe('checkText speed', () => {
  it.each([
    'a', 'a ', 'a.', '1 ', '1', '@a', 'as', '*$', '4@', '@し', 'k i l l ', 'しね', 'I', 'aI', 'ち ん ', 'Nice try, everyone! ',
  ])('reads 5,000 characters of %j in under 150 ms, best of three', (piece) => {
    const times = [1, 2, 3].map((run) => {
      const text = piece.repeat(5000).slice(0, 4999) + run;
      const start = performance.now();
      checkText(text);
      return performance.now() - start;
    });
    // CI is several times slower than a laptop, and a pattern whose time explodes still goes far over this.
    expect(Math.min(...times)).toBeLessThan(150);
  });

  it('remembers the last 2,000 texts', () => {
    const work = jest.spyOn(String.prototype, 'normalize');
    const timesWorked = (text) => {
      work.mockClear();
      checkText(text);
      return work.mock.calls.length;
    };
    try {
      expect(timesWorked('Fine words')).toBeGreaterThan(0);
      expect(timesWorked('Fine words')).toBe(0);
      expect(checkText('You asshole')).toBe('harassment');
      expect(timesWorked('You asshole')).toBe(0);
      expect(checkText('You asshole')).toBe('harassment');
      for (let i = 0; i < 2000; i++) checkText(`Line ${i}`);
      expect(timesWorked('Line 0')).toBe(0);
      expect(timesWorked('Fine words')).toBeGreaterThan(0);
    } finally {
      work.mockRestore();
    }
  });
});

describe('textKey', () => {
  const SAME = [
    ['Ａｉｋｏ\u200b', 'aiko'],
    ['Nice try!', 'nice  TRY'],
    ['K-a-t-o', 'kato'],
    ['Kаtо', 'kato'],
    ['K4t0', 'kato'],
    ['Katoooo', 'kato'],
    ['José', 'Jose'],
    ['ｶﾞﾁﾝｺ', 'ガチンコ'],
    ['PauI', 'Paul'],
    ['SIayer', 'Slayer'],
    ['Bi|1', 'Bill'],
    ['Cœur', 'Coeur'],
    ['Ælfred', 'Aelfred'],
    ['Νίκος', 'ΝΙΚΟΣ'],
    ['Δήμητρα', 'ΔΗΜΗΤΡΑ'],
    ['Μύρων Υψηλός', 'ΜΥΡΩΝ ΥΨΗΛΟΣ'],
    ['Γιώργος 10', 'ΓΙΩΡΓΟΣ 10'],
    ['Ευθύμης', 'ΕΥΘΥΜΗΣ'],
    ['Νιόβη 🔥', 'ΝΙΟΒΗ 🔥'],
    ['Дмитрий Южный', 'ДМИТРИЙ ЮЖНЫЙ'],
    ['ΗΥΜΝ', 'Hymn'],
    ['Keνin', 'Kevin'],
    ['Lυna', 'Luna'],
    ['Brμno', 'Bruno'],
    ['Aηna', 'Anna'],
    ['Ｋｅνｉｎ', 'Kevin'],
    ['𝐊𝐞ν𝐢𝐧', 'Kevin'],
    ['Éνé', 'Eve'],
    ['Κеνіп', 'Kevin'],
    ['🅚🅔ν🅘🅝', 'Kevin'],
  ];

  it.each(SAME)('is the same for %j and %j', (one, other) => {
    expect(textKey(one)).toBe(textKey(other));
  });

  it.each([...SAME.flat(), 'Θεσσαλονίκη', 'DJ Μυρτώ', 'さくら!', '🔥🔥', '10/10'])('of the key of %j is that key', (text) => {
    expect(textKey(textKey(text))).toBe(textKey(text));
  });

  it.each([
    ['Aiko', 'Aika'],
    ['Quiet Otter 42', 'Quiet Otter 43'],
    ['さくら', 'ざくら'],
    ['🔥', '🎉'],
    ['!!!', '???'],
    ['\u200b', '\u200b\u2060'],
  ])('differs for %j and %j', (one, other) => {
    expect(textKey(one)).not.toBe(textKey(other));
  });

  it('keeps the keys that are already saved', () => {
    const SAVED = {
      Aiko: 'aiko', 'Quiet Otter 41': 'quietoterai', 'Player-1a2b3c4d': 'piayeria2becad', "C'est raté !": 'cestrate', Straße: 'strabe',
      'Łukasz Żółć': 'iukaszoic', Дима: 'диma', 'さくら!': 'さくら', 민수: '민수', नमस्ते: 'नमस्ते', '10/10': 'ioio', '🔥🔥': '🔥',
      Paul: 'paui', Cœur: 'coeur', 'аеорсух': 'aeopcyx', Νίκος: 'niko', Μήνυμα: 'mhnyma', Θεσσαλονίκη: 'θeoaλonikh', Keνin: 'kevin',
    };
    expect(Object.fromEntries(Object.keys(SAVED).map((text) => [text, textKey(text)]))).toEqual(SAVED);
  });
});
