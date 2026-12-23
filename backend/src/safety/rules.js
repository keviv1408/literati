'use strict';

const RULES_VERSION = 1;
const AGE_GROUPS = ['under_13', '13_to_17', 'adult'];
const TEEN_ANSWER_MS = 365 * 24 * 60 * 60 * 1000;

const UNDER_13_REFUSAL = { error: "You can't play Literati.", code: 'under_13' };

function answerErrors({ ageGroup, rulesVersion }) {
  const errors = [];
  if (!AGE_GROUPS.includes(ageGroup)) errors.push(`ageGroup must be one of: ${AGE_GROUPS.join(', ')}`);
  if (!Number.isInteger(rulesVersion) || rulesVersion < 1) errors.push('rulesVersion must be a whole number of at least 1');
  return errors;
}

function newAnswer({ ageGroup, rulesVersion }) {
  // A page can be newer than this server, and a version above ours would skip the next rules.
  return { ageGroup, rulesVersion: Math.min(rulesVersion, RULES_VERSION), answeredAt: Date.now() };
}

module.exports = { RULES_VERSION, AGE_GROUPS, TEEN_ANSWER_MS, UNDER_13_REFUSAL, answerErrors, newAnswer };
