'use strict';

const { createHash, randomInt } = require('crypto');
const { adjectives, animals } = require('./nameWords.json');

// 13 to 17 look like a player's age. The others are crude or hateful jokes, or bad luck, in some countries.
const SKIPPED_NUMBERS = [13, 14, 15, 16, 17, 24, 41, 42, 49, 69, 88];
const NUMBERS = Array.from({ length: 90 }, (_, i) => i + 10).filter((number) => !SKIPPED_NUMBERS.includes(number));
const GENERATED_NAME = new RegExp(`^(?:${adjectives.join('|')}) (?:${animals.join('|')}) [1-9]\\d$`);

function _nameAt(adjective, animal, number) {
  return `${adjectives[adjective % adjectives.length]} ${animals[animal % animals.length]} ${NUMBERS[number % NUMBERS.length]}`;
}

// Never add, drop or move a word in the lists, or change SKIPPED_NUMBERS: that gives almost everyone another name.
function generatedName(playerId) {
  const hash = createHash('sha256').update(playerId).digest();
  return _nameAt(hash.readUInt32BE(0), hash.readUInt32BE(4), hash.readUInt32BE(8));
}

function isGeneratedName(name) {
  return GENERATED_NAME.test(name);
}

function suggestNames(count) {
  const names = new Set();
  while (names.size < count) {
    names.add(_nameAt(randomInt(adjectives.length), randomInt(animals.length), randomInt(NUMBERS.length)));
  }
  return [...names];
}

module.exports = { generatedName, isGeneratedName, suggestNames };
