'use strict';

const { getGuestSession } = require('./guestSessionStore');
const { getSocketProfile } = require('./accountProfile');
const { verifyAccountToken } = require('./verifyAccountToken');
const { readForSocket, withReadSignal } = require('../ws/socketRead');

async function resolveSocketIdentity(ws, token, getSupabase) {
  if (!token) return null;
  const guest = getGuestSession(token);
  if (guest) {
    return { userId: guest.sessionId, displayName: guest.displayName, avatarId: guest.avatarId ?? null,
      isGuest: true, guestRecoveryKey: guest.recoveryKey ?? null, answer: guest.answer };
  }
  if (/^[0-9a-f]{64}$/.test(token)) return null;

  const db = getSupabase();
  return readForSocket(ws, signal => withReadSignal(signal, async () => {
    const user = await verifyAccountToken(db, token);
    signal.throwIfAborted();
    if (!user) return null;
    const profile = await getSocketProfile(db, user);
    signal.throwIfAborted();
    return { userId: user.id, ...profile, isGuest: false };
  }));
}

module.exports = { resolveSocketIdentity };
