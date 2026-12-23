'use strict';

const { generatedName, isGeneratedName } = require('./names');
const { canMakeLines, getPolicy, isAdult, publicName } = require('./policy');
const { checkText, textKey } = require('./textRules');

// Only IDs from fillWithBots are sure to have a bot's name.
const NAMED_BOT = /^bot_\d+_\d+$/;
const LINE_ID = /\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.wav$/i;

/** The clip's ID, or undefined for an address that has none. */
function lineIdOf({ audioUrl }) {
  return LINE_ID.exec(audioUrl)?.[1].toLowerCase();
}

function _publicNameOf(player) {
  return typeof player.displayName === 'string'
    ? publicName(player, getPolicy(player.playerId)) : generatedName(player.playerId);
}

function _safeNameOf(player) {
  const name = _publicNameOf(player);
  return isGeneratedName(name) ? name : generatedName(player.playerId);
}

function _allowedLines({ playerId, customTaunts }) {
  const policy = getPolicy(playerId);
  if (!customTaunts || !canMakeLines(policy)) return undefined;
  const isAllowed = (line) => !policy.removedLines.has(lineIdOf(line))
    && !policy.removedLineTexts.has(textKey(line.text)) && !checkText(line.text);
  const lines = { given: customTaunts.given.filter(isAllowed), denied: customTaunts.denied.filter(isAllowed) };
  return lines.given.length || lines.denied.length ? lines : undefined;
}

/**
 * What this viewer may see of these players: { key, nameOf(player), linesOf(player) }.
 * Viewers with the same key see the same, so one frame does for all of them.
 */
function viewFor(viewerId, players) {
  const policy = getPolicy(viewerId);
  const adult = isAdult(policy);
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
    linesOf: (player) => isHidden(player) ? undefined : _allowedLines(player),
  };
}

module.exports = { viewFor, lineIdOf };
