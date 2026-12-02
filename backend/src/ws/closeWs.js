'use strict';

// Render's proxy never forwards server-initiated close frames, so the browser
// would keep a dead socket that still looks OPEN. Announce the close as a
// message first; the client closes from its side, which does get through.
function closeWithNotice(ws, code, reason) {
  if (ws.readyState === 1 /* OPEN */) {
    ws.send?.(JSON.stringify({ type: 'closing', code, reason }));
  }
  ws.close?.(code, reason);
}

function rejectSpectatorConnection(ws, query) {
  const roles = Array.isArray(query.role) ? query.role : [query.role];
  if (!roles.includes('spectator') && !['spectate', 'spectatorToken', 'spectator_token'].some(key => Object.hasOwn(query, key))) {
    return false;
  }
  closeWithNotice(ws, 4003, 'Player connections only');
  return true;
}

module.exports = { closeWithNotice, rejectSpectatorConnection };
