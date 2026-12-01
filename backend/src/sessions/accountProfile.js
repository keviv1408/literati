const { ownsSly } = require('../services/rewards');
const { accountDisplayName } = require('./accountDisplayName');

async function getAccountProfile(supabase, userId, fallback) {
  try {
    const { data } = await supabase.from('user_profiles')
      .select('display_name, avatar_id').eq('id', userId).maybeSingle();
    if (data?.display_name) return { displayName: data.display_name, avatarId: data.avatar_id === 'avatar-13' && !await ownsSly(supabase, userId) ? null : data.avatar_id };
  } catch {
    // Existing accounts can still play when profile storage is unavailable.
  }
  return fallback.avatarId === 'avatar-13' ? { ...fallback, avatarId: null } : fallback;
}

function getSocketProfile(supabase, user) {
  return getAccountProfile(supabase, user.id, {
    displayName: accountDisplayName(user),
    avatarId: user.user_metadata?.avatar_id ?? null,
  });
}

module.exports = { getAccountProfile, getSocketProfile };
