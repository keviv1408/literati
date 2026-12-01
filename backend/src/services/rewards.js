const { chooseLobbyAvatar } = require('../lobby/availableAvatar');

async function getRewardProgress(db, owner) {
  const { data, error } = await db.rpc('reward_progress', { owner });
  if (error || !data) throw error || new Error('Missing reward progress');
  return data;
}

async function ownsSly(db, owner) {
  try {
    return (await getRewardProgress(db, owner)).owned.includes('avatar-13');
  } catch {
    return false;
  }
}

async function deliverGuestReceipts(db, generation, connections, send) {
  if (!generation) return;
  const { data, error } = await db
    .from('reward_finishes')
    .select('seat_player_id,receipt')
    .eq('match_generation', generation)
    .not('receipt', 'is', null)
    .is('redeemed_by', null);
  if (error) throw error;
  for (const row of data) {
    const ws = connections.get(row.seat_player_id);
    if (ws) send(ws, { type: 'reward_receipt', receipt: row.receipt });
  }
}
async function validateGameAvatars(db, seats) {
  const reserved = seats.filter((seat) => seat.avatarId !== 'avatar-13');
  const valid = await Promise.all(
    seats.map(
      async (seat) =>
        seat.avatarId === 'avatar-13' && !seat.isBot && !seat.isGuest && (await ownsSly(db, seat.playerId)),
    ),
  );
  let slyTaken = false;
  return seats.map((seat, index) => {
    if (seat.avatarId !== 'avatar-13') return seat;
    if (valid[index] && !slyTaken) {
      slyTaken = true;
      return seat;
    }
    const replacement = { ...seat, avatarId: chooseLobbyAvatar(null, reserved) };
    reserved.push(replacement);
    return replacement;
  });
}

async function rematchPreferences(db, seats) {
  const preferences = await Promise.all(
    seats.map(async (seat) => {
      if (seat.isGuest || seat.isBot) return seat;
      try {
        const { data } = await db
          .from('user_profiles')
          .select('avatar_id')
          .eq('id', seat.playerId)
          .maybeSingle();
        if (data?.avatar_id === 'avatar-13' || (data?.avatar_id && seat.avatarId === 'avatar-13'))
          return { ...seat, avatarId: data.avatar_id };
      } catch {}
      return seat;
    }),
  );
  const reserved = preferences.filter((preferred, index) => preferred.avatarId === seats[index].avatarId);
  return preferences.map((preferred, index) => {
    const current = seats[index];
    if (current.avatarId === preferred.avatarId) return current;
    const occupied = reserved.some((seat) => seat.avatarId === preferred.avatarId);
    const fallback = current.avatarId === 'avatar-13' ? null : current.avatarId;
    const avatarId = chooseLobbyAvatar(occupied ? fallback : preferred.avatarId, reserved);
    const seat = { ...current, avatarId };
    reserved.push(seat);
    return seat;
  });
}

module.exports = {
  validateGameAvatars,
  rematchPreferences,
  getRewardProgress,
  ownsSly,
  deliverGuestReceipts,
};
