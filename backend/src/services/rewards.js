const { chooseLobbyAvatar, isRewardAvatar } = require('../lobby/availableAvatar');

async function getRewardProgress(db, owner) {
  const { data, error } = await db.rpc('reward_progress', { owner });
  if (error || !data) throw error || new Error('Missing reward progress');
  return data;
}

async function ownsRewardAvatar(db, owner, avatarId) {
  try {
    return (await getRewardProgress(db, owner)).owned.includes(avatarId);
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
  const reserved = seats.filter((seat) => !isRewardAvatar(seat.avatarId));
  const valid = await Promise.all(
    seats.map(
      async (seat) =>
        isRewardAvatar(seat.avatarId) && !seat.isBot && !seat.isGuest && (await ownsRewardAvatar(db, seat.playerId, seat.avatarId)),
    ),
  );
  const taken = new Set();
  return seats.map((seat, index) => {
    if (!isRewardAvatar(seat.avatarId)) return seat;
    if (valid[index] && !taken.has(seat.avatarId)) {
      taken.add(seat.avatarId);
      return seat;
    }
    const replacement = { ...seat, avatarId: chooseLobbyAvatar(null, reserved) };
    reserved.push(replacement);
    return replacement;
  });
}

async function rematchPreferences(db, seats, roundId) {
  const owners = seats.filter(seat => !seat.isBot && !seat.isGuest).map(seat => seat.playerId);
  if (!owners.length || !roundId) return seats;
  const { data, error } = await db.from('user_profiles').select('id,avatar_id')
    .eq('avatar_equip_round', roundId).in('id', owners);
  if (error || !data?.length) return seats;
  const choices = new Map(data.map(row => [row.id, row.avatar_id]));
  const preferences = seats.map(seat => choices.has(seat.playerId)
    ? { ...seat, avatarId: choices.get(seat.playerId) } : seat);
  const reserved = preferences.filter((preferred, index) => preferred.avatarId === seats[index].avatarId);
  return preferences.map((preferred, index) => {
    const current = seats[index];
    if (current.avatarId === preferred.avatarId) return current;
    const occupied = reserved.some((seat) => seat.avatarId === preferred.avatarId);
    const fallback = isRewardAvatar(current.avatarId) ? null : current.avatarId;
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
  ownsRewardAvatar,
  isRewardAvatar,
  deliverGuestReceipts,
};
