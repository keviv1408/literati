'use strict';

function isVoicePlayer(player) {
  return player.isGuest === false && !player.isBot;
}

function hasEnoughVoicePlayers(players) {
  return players.filter(isVoicePlayer).length >= 2;
}

module.exports = { isVoicePlayer, hasEnoughVoicePlayers };
