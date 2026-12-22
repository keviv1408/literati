'use strict';

const { getAccountProfile, getPublicSeatNames } = require('../sessions/accountProfile');

const ACCOUNT = '11111111-1111-4111-8111-111111111111';

function _profiles(displayName) {
  const row = { id: ACCOUNT, display_name: displayName, avatar_id: 'avatar-2' };
  return { from: () => ({ select: () => ({
    eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }),
    in: async () => ({ data: [row], error: null }),
  }) }) };
}

describe('names of signed-in players', () => {
  it.each([['Ana 花子', 'Ana 花子'], ['An\u0007a', 'Player']])('reads %j as %j', async (stored, shown) => {
    const db = _profiles(stored);
    expect((await getAccountProfile(db, ACCOUNT, { displayName: 'Player', avatarId: null })).displayName).toBe(shown);
    expect((await getPublicSeatNames(db, [{ playerId: ACCOUNT, isGuest: false }])).get(ACCOUNT)).toBe(shown);
  });
});
