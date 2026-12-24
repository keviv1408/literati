'use strict';

const { createHash } = require('crypto');
const { generatedName, isGeneratedName, suggestNames } = require('../safety/names');
const { adjectives, animals } = require('../safety/nameWords.json');
const { checkText } = require('../safety/textRules');

const PLAYER_IDS = Array.from({ length: 5000 }, (_, i) => `player-${i}`);

describe('the word lists', () => {
  it('hold at least 40 adjectives and 40 animals, each once', () => {
    for (const words of [adjectives, animals]) {
      expect(new Set(words).size).toBe(words.length);
      expect(words.length).toBeGreaterThanOrEqual(40);
    }
  });

  it('never change, because the names players already have come from them', () => {
    const hash = createHash('sha256').update(JSON.stringify({ adjectives, animals })).digest('hex');
    expect(hash).toBe('928f22dd5a87dd745ee5efc2fae359d85fb8d0f7fe07171df1084573592460b7');
  });

  it('only make names of at most 20 characters that pass the text check', () => {
    const failures = [];
    for (const adjective of adjectives) {
      for (const animal of animals) {
        for (let number = 10; number <= 99; number++) {
          const name = `${adjective} ${animal} ${number}`;
          if (name.length > 20 || !isGeneratedName(name) || checkText(name) !== null) failures.push(name);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('generatedName', () => {
  it('gives one player the same name every time', () => {
    const id = '3f0c8a52-6d0b-4c55-9f1e-2b7d1a9e4c10';
    expect(generatedName(id)).toBe(generatedName(id));
    expect(isGeneratedName(generatedName(id))).toBe(true);
  });

  it('keeps the names players already have', () => {
    expect(generatedName('3f0c8a52-6d0b-4c55-9f1e-2b7d1a9e4c10')).toBe('Clever Mustang 19');
    expect(generatedName('00000000-0000-0000-0000-000000000000')).toBe('Peaceful Capybara 26');
  });

  it('always makes a name from the lists, and rarely the same one twice', () => {
    const names = PLAYER_IDS.map(generatedName);
    expect(names.filter((name) => !isGeneratedName(name))).toEqual([]);
    expect(new Set(names).size).toBeGreaterThan(4900);
  });
});

describe('isGeneratedName', () => {
  it('knows a name from the lists', () => {
    expect(isGeneratedName('Quiet Otter 41')).toBe(true);
  });

  it.each([
    'Quiet Otter', 'quiet otter 41', 'Quiet Otter 412', 'Aiko',
    'Quiet Otter 4', 'Quiet Otter 09', 'Otter Quiet 41', 'Quiet  Otter 41', ' Quiet Otter 41', 'Quiet Otter 41\n', '',
  ])('refuses %j', (name) => {
    expect(isGeneratedName(name)).toBe(false);
  });
});

describe('suggestNames', () => {
  it('gives as many different names from the lists as asked', () => {
    for (const count of [0, 1, 6, 200]) {
      const names = suggestNames(count);
      expect(names).toHaveLength(count);
      expect(new Set(names).size).toBe(count);
      expect(names.filter((name) => !isGeneratedName(name))).toEqual([]);
    }
  });

  it('gives other names the next time', () => {
    expect(suggestNames(6)).not.toEqual(suggestNames(6));
  });
});

it('never picks a number that looks like an age, a crude joke or bad luck', () => {
  const numbers = [...PLAYER_IDS.map(generatedName), ...suggestNames(5000)].map((name) => Number(name.slice(-2)));
  expect(numbers.filter((number) => [13, 14, 15, 16, 17, 24, 41, 42, 49, 69, 88].includes(number))).toEqual([]);
  expect(Math.min(...numbers)).toBe(10);
  expect(Math.max(...numbers)).toBe(99);
});
