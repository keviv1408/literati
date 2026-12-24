'use strict';

const { generatedName, isGeneratedName } = require('./names');
const { canMakeLines, getPolicy, isAdult, loadMissingPolicies, publicName } = require('./policy');
const { RULES_VERSION } = require('./rules');
const { checkText, textKey } = require('./textRules');

// Only IDs from fillWithBots are sure to have a bot's name.
const NAMED_BOT = /^bot_\d+_\d+$/;
const LINE_ID = /\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.wav$/i;

/** The clip's ID, or undefined for an address that has none. */
function lineIdOf({ audioUrl }) {
  return LINE_ID.exec(audioUrl)?.[1].toLowerCase();
}

/** A finished game's seat has no age, only that this guest agreed, and that counts for the name in that game alone. */
function _namePolicyOf({ playerId, isGuest, agreed, adult }) {
  const policy = getPolicy(playerId);
  // An account's own answer is in the database, where a moderator can clear it.
  const isKept = isGuest && agreed && adult === undefined && !policy.ageGroup;
  return isKept ? { ...policy, rulesVersion: RULES_VERSION } : policy;
}

function _publicNameOf(player) {
  return typeof player.displayName === 'string'
    ? publicName(player, _namePolicyOf(player)) : generatedName(player.playerId);
}

function _safeNameOf(player) {
  const name = _publicNameOf(player);
  return isGeneratedName(name) ? name : generatedName(player.playerId);
}

/** False for a line that was removed, by clip or by text, and for one the text check refuses now. */
function isLineAllowed(line, { removedLines, removedLineTexts }) {
  return !removedLines.has(lineIdOf(line)) && !removedLineTexts.has(textKey(line.text)) && !checkText(line.text);
}

/** A seat without the lines that are not allowed. Lines that are only off for now stay, because that can end. */
function withAllowedLines(player) {
  if (!player.customTaunts) return player;
  const policy = getPolicy(player.playerId);
  const isAllowed = (line) => isLineAllowed(line, policy);
  const { customTaunts, ...seat } = player;
  const lines = { given: customTaunts.given.filter(isAllowed), denied: customTaunts.denied.filter(isAllowed) };
  return lines.given.length || lines.denied.length ? { ...seat, customTaunts: lines } : seat;
}

/**
 * What this viewer may see of these players: { key, nameOf(player), linesOf(player) }.
 * Viewers with the same key see the same, so one frame does for all of them. Without a viewer, names are app-made.
 */
function viewFor(viewerId, players) {
  const policy = getPolicy(viewerId);
  const adult = Boolean(viewerId) && isAdult(policy);
  const isHidden = ({ playerId }) => !adult || policy.blocked.has(playerId);

  function nameOf(player) {
    if (player.playerId === viewerId || NAMED_BOT.test(player.playerId)) return player.displayName;
    return isHidden(player) ? _safeNameOf(player) : _publicNameOf(player);
  }

  const own = players.find(({ playerId }) => playerId === viewerId);
  const othersSeeOwnName = !own || own.displayName === (adult ? _publicNameOf : _safeNameOf)(own);
  const isShared = othersSeeOwnName && !(adult && players.some(isHidden));
  const sharedKey = adult ? 'full' : 'safe';
  return {
    key: isShared ? sharedKey : `player:${viewerId}`,
    nameOf,
    linesOf: (player) => isHidden(player) || !canMakeLines(getPolicy(player.playerId)) ? undefined : withAllowedLines(player).customTaunts,
  };
}

/**
 * playerId → the name this viewer may see. Each row is { playerId, displayName, isGuest?, agreed? }, the last two from
 * the seat of a finished game. `viewerAnswer` is the one in a guest's session, because memory can have lost it.
 * Without a viewer, or when a load fails, names are app-made.
 */
async function namesFor(db, viewerId, rows, viewerAnswer) {
  const answers = new Map(rows.map(({ playerId }) => [playerId, undefined]));
  answers.set(viewerId, viewerAnswer);
  const loaded = Boolean(viewerId)
    && await loadMissingPolicies(db, [...answers].map(([playerId, answer]) => ({ playerId, answer })));
  const { nameOf } = viewFor(loaded ? viewerId : null, []);
  return new Map(rows.map((row) => [row.playerId, row.playerId === viewerId ? row.displayName : nameOf(row)]));
}

module.exports = { viewFor, lineIdOf, isLineAllowed, withAllowedLines, namesFor };
