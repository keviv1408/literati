const { VALID_AVATAR_IDS } = require('../sessions/guestSessionStore');

function isRewardAvatar(id) {
  return ['avatar-13', 'avatar-14', 'avatar-15', 'avatar-16'].includes(id);
}

function chooseLobbyAvatar(preferred, players) {
  if (isRewardAvatar(preferred)) return preferred;
  const taken = new Set(Array.from(players, player => player.avatarId));
  if (VALID_AVATAR_IDS.includes(preferred) && !taken.has(preferred)) return preferred;
  const free = VALID_AVATAR_IDS.filter(id => !taken.has(id));
  return free[Math.floor(Math.random() * free.length)] ?? null;
}

module.exports = { chooseLobbyAvatar, isRewardAvatar };
