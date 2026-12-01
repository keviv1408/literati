const { VALID_AVATAR_IDS } = require('../sessions/guestSessionStore');

function chooseLobbyAvatar(preferred, players) {
  const taken = new Set(Array.from(players, player => player.avatarId));
  if ((VALID_AVATAR_IDS.includes(preferred) || preferred === 'avatar-13') && !taken.has(preferred)) return preferred;
  const free = VALID_AVATAR_IDS.filter(id => !taken.has(id));
  return free[Math.floor(Math.random() * free.length)] ?? null;
}

module.exports = { chooseLobbyAvatar };
