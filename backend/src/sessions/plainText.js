'use strict';

// Names and recovery keys are saved with the game, so only plain text goes in.
const NOT_PLAIN = /[\p{Cc}\p{Cs}]/u;

function isPlainText(text) {
  return !NOT_PLAIN.test(text);
}

module.exports = { isPlainText };
